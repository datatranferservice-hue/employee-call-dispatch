import express from "express";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { query, transaction, healthcheck } from "./db.js";
import { chooseEmployee, isWithinBusinessHours, normalizeStrategy } from "./routing.js";
import { canCreateRole, isTerminalCallStatus, isValidCallStatus } from "./policy.js";
import { telephonyStatus, placeTestCall } from "./telephony.js";

const app = express();
const PORT = Number(process.env.PORT || 3000);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SESSION_HOURS = Number(process.env.SESSION_HOURS || 12);
const allowedOrigins = new Set(String(process.env.ALLOWED_ORIGINS || "").split(",").map(v => v.trim()).filter(Boolean));
const production = process.env.NODE_ENV === "production";
const loginWindowMs = Number(process.env.LOGIN_WINDOW_MINUTES || 15) * 60_000;
const loginMaxAttempts = Number(process.env.LOGIN_MAX_ATTEMPTS || 8);
const loginAttempts = new Map();

function loginRateLimit(req, res, next) {
  const key = String(req.ip || req.socket?.remoteAddress || "unknown");
  const now = Date.now();
  const entry = loginAttempts.get(key);
  if (!entry || now - entry.startedAt >= loginWindowMs) {
    loginAttempts.set(key, { startedAt: now, attempts: 1 });
    return next();
  }
  entry.attempts += 1;
  if (entry.attempts > loginMaxAttempts) {
    res.set("Retry-After", String(Math.ceil((loginWindowMs - (now - entry.startedAt)) / 1000)));
    return res.status(429).json({ ok: false, error: "Too many login attempts. Please try again later." });
  }
  next();
}

app.set("trust proxy", Number(process.env.TRUST_PROXY || 1));
app.use((req, res, next) => {
  res.set({
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    "Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'"
  });
  const origin = req.headers.origin;
  if (origin && (allowedOrigins.has(origin) || (!production && allowedOrigins.size === 0))) {
    res.set("Access-Control-Allow-Origin", origin);
    res.set("Vary", "Origin");
    res.set("Access-Control-Allow-Headers", "Content-Type, Authorization, X-CallFlow-Signature");
    res.set("Access-Control-Allow-Methods", "GET,POST,PATCH,PUT,DELETE,OPTIONS");
  }
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});
app.use(express.json({
  limit: process.env.MAX_JSON_BODY || "1mb",
  verify: (req, _res, buffer) => { req.rawBody = buffer; }
}));
app.get("/", (_req, res) => res.sendFile(path.join(ROOT, "index.html")));
app.get("/index.html", (_req, res) => res.sendFile(path.join(ROOT, "index.html")));

const jsonError = (res, status, message) => res.status(status).json({ ok: false, error: message });
const sha256 = value => crypto.createHash("sha256").update(value).digest("hex");
const safeEqual = (a, b) => {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
};
const passwordHash = async password => {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = await new Promise((resolve, reject) => crypto.scrypt(password, salt, 64, (error, key) => error ? reject(error) : resolve(key)));
  return "scrypt$" + salt + "$" + derived.toString("hex");
};
const passwordValid = async (password, stored) => {
  const [algorithm, salt, encoded] = String(stored).split("$");
  if (algorithm !== "scrypt" || !salt || !encoded) return false;
  const derived = await new Promise((resolve, reject) => crypto.scrypt(password, salt, 64, (error, key) => error ? reject(error) : resolve(key)));
  return safeEqual(derived.toString("hex"), encoded);
};
async function audit(organizationId, actorUserId, eventType, metadata = {}) {
  await query("INSERT INTO audit_events(organization_id,actor_user_id,event_type,metadata) VALUES($1,$2,$3,$4)", [organizationId, actorUserId || null, eventType, metadata]);
}
async function auth(req, res, next) {
  try {
    const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    if (!token) return jsonError(res, 401, "Authentication required");
    const result = await query(`SELECT u.id,u.organization_id,u.name,u.email,u.role,u.active,e.id employee_id
      FROM sessions s JOIN users u ON u.id=s.user_id LEFT JOIN employees e ON e.user_id=u.id
      WHERE s.token_hash=$1 AND s.expires_at>now()`, [sha256(token)]);
    if (!result.rowCount || !result.rows[0].active) return jsonError(res, 401, "Session expired or account inactive");
    req.user = result.rows[0];
    next();
  } catch (error) { next(error); }
}
const requireRole = (...roles) => (req, res, next) => roles.includes(req.user.role) ? next() : jsonError(res, 403, "Insufficient permission");
const webhookAuthorized = req => {
  const secret = process.env.TELEPHONY_WEBHOOK_SECRET;
  if (process.env.NODE_ENV === "production" && !secret) return { ok: false, status: 503, error: "Telephony webhook is not configured" };
  if (!secret) return { ok: true };
  const supplied = String(req.headers["x-callflow-signature"] || "");
  const expected = crypto.createHmac("sha256", secret).update(req.rawBody || Buffer.alloc(0)).digest("hex");
  return safeEqual(supplied, expected)
    ? { ok: true }
    : { ok: false, status: 401, error: "Invalid webhook signature" };
};

app.get("/api/health", async (_req, res, next) => {
  try {
    const database = await healthcheck();
    res.json({
      ok: true,
      service: "CallFlow Command",
      version: "2.1.1",
      database: "connected",
      databaseTime: database.database_time,
      telephony: telephonyStatus()
    });
  } catch (error) { next(error); }
});

app.post("/api/auth/login", loginRateLimit, async (req, res, next) => {
  try {
    const email = String(req.body?.email || "").trim().toLowerCase();
    const password = String(req.body?.password || "");
    if (!email || !password) return jsonError(res, 400, "Email and password are required");
    const result = await query("SELECT * FROM users WHERE email=$1 AND active=true ORDER BY created_at LIMIT 1", [email]);
    if (!result.rowCount || !(await passwordValid(password, result.rows[0].password_hash))) {
      await new Promise(resolve => setTimeout(resolve, 350));
      return jsonError(res, 401, "Incorrect email or password");
    }
    const user = result.rows[0];
    const token = crypto.randomBytes(32).toString("base64url");
    await query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES($1,$2,now()+($3 || ' hours')::interval)", [sha256(token), user.id, SESSION_HOURS]);
    await audit(user.organization_id, user.id, "auth.login", { ip: req.ip });
    res.json({ ok: true, token, user: { id: user.id, name: user.name, email: user.email, role: user.role } });
  } catch (error) { next(error); }
});
app.post("/api/auth/logout", auth, async (req, res, next) => {
  try {
    const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    await query("DELETE FROM sessions WHERE token_hash=$1", [sha256(token)]);
    res.json({ ok: true });
  } catch (error) { next(error); }
});
app.get("/api/me", auth, (req, res) => res.json({ ok: true, user: req.user }));

app.get("/api/admin/telephony/status", auth, requireRole("owner", "admin"), async (req, res, next) => {
  try {
    const employee = await query(`SELECT id,active,phone_verified,phone_approved,
      (forwarding_phone IS NOT NULL AND length(trim(forwarding_phone)) > 0) AS has_forwarding_phone
      FROM employees WHERE organization_id=$1 AND user_id=$2 LIMIT 1`, [req.user.organization_id, req.user.id]);
    const ownerEmployee = employee.rows[0] || null;
    const ownerPhoneReady = Boolean(ownerEmployee?.active && ownerEmployee?.phone_verified && ownerEmployee?.phone_approved && ownerEmployee?.has_forwarding_phone);
    const status = telephonyStatus();
    res.json({
      ok: true,
      telephony: status,
      ownerPhoneReady,
      readyForOutboundTest: Boolean(status.configured && status.outboundTestSupported && ownerPhoneReady)
    });
  } catch (error) { next(error); }
});

app.post("/api/admin/telephony/test-call", auth, requireRole("owner", "admin"), async (req, res, next) => {
  try {
    const employee = await query(`SELECT id,forwarding_phone,active,phone_verified,phone_approved
      FROM employees WHERE organization_id=$1 AND user_id=$2 LIMIT 1`, [req.user.organization_id, req.user.id]);
    if (!employee.rowCount) return jsonError(res, 400, "Owner account has no employee profile");
    const target = employee.rows[0];
    if (!target.active || !target.phone_verified || !target.phone_approved || !target.forwarding_phone) {
      return jsonError(res, 409, "Owner forwarding phone must be saved, verified, approved and active before a test call");
    }
    const status = telephonyStatus();
    if (!status.configured) return jsonError(res, 503, "Telephony provider is not fully configured");
    const call = await placeTestCall(target.forwarding_phone);
    await audit(req.user.organization_id, req.user.id, "telephony.test_call", {
      provider: call.provider,
      providerCallId: call.providerCallId,
      status: call.status,
      employeeId: target.id
    });
    res.status(202).json({ ok: true, call });
  } catch (error) {
    if (error?.code === "TELEPHONY_NOT_CONFIGURED") return jsonError(res, 503, error.message);
    if (error?.code === "TELEPHONY_PROVIDER_ERROR") return jsonError(res, 502, "Telephony provider rejected the test call request");
    next(error);
  }
});

app.get("/api/dashboard", auth, async (req, res, next) => {
  try {
    const org = req.user.organization_id;
    if (req.user.role === "employee") {
      const [employee, calls, appointments] = await Promise.all([
        query(`SELECT e.id,e.forwarding_phone,e.phone_verified,e.phone_approved,e.on_duty,e.busy,e.routed_calls,e.last_routed_at,e.active,
          u.name,u.email,u.role,(SELECT clock_in FROM shifts WHERE employee_id=e.id AND clock_out IS NULL ORDER BY clock_in DESC LIMIT 1) clock_in
          FROM employees e JOIN users u ON u.id=e.user_id WHERE e.organization_id=$1 AND e.id=$2`, [org, req.user.employee_id]),
        query("SELECT id,employee_id,caller_phone,status,started_at,answered_at,ended_at FROM calls WHERE organization_id=$1 AND employee_id=$2 ORDER BY started_at DESC LIMIT 100", [org, req.user.employee_id]),
        query("SELECT * FROM appointments WHERE organization_id=$1 AND employee_id=$2 ORDER BY scheduled_at LIMIT 100", [org, req.user.employee_id])
      ]);
      return res.json({ ok: true, employees: employee.rows, calls: calls.rows, appointments: appointments.rows, settings: null, audit: [] });
    }
    const [employees, calls, appointments, settings, events] = await Promise.all([
      query(`SELECT e.*,u.name,u.email,u.role,
        (SELECT clock_in FROM shifts WHERE employee_id=e.id AND clock_out IS NULL ORDER BY clock_in DESC LIMIT 1) clock_in
        FROM employees e LEFT JOIN users u ON u.id=e.user_id WHERE e.organization_id=$1 ORDER BY u.name`, [org]),
      query("SELECT * FROM calls WHERE organization_id=$1 ORDER BY started_at DESC LIMIT 100", [org]),
      query(`SELECT a.*,u.name employee_name FROM appointments a LEFT JOIN employees e ON e.id=a.employee_id
        LEFT JOIN users u ON u.id=e.user_id WHERE a.organization_id=$1 ORDER BY scheduled_at LIMIT 100`, [org]),
      query("SELECT * FROM organization_settings WHERE organization_id=$1", [org]),
      query("SELECT * FROM audit_events WHERE organization_id=$1 ORDER BY created_at DESC LIMIT 100", [org])
    ]);
    res.json({ ok: true, employees: employees.rows, calls: calls.rows, appointments: appointments.rows, settings: settings.rows[0], audit: events.rows });
  } catch (error) { next(error); }
});

app.post("/api/admin/employees", auth, requireRole("owner", "admin"), async (req, res, next) => {
  try {
    const { name, email, password, role = "employee", forwardingPhone } = req.body || {};
    if (!name || !email || !password || password.length < 12) return jsonError(res, 400, "Name, email and a password of at least 12 characters are required");
    if (!canCreateRole(req.user.role, role)) return jsonError(res, 403, "You cannot create an account with that role");
    const hash = await passwordHash(password);
    const result = await transaction(async client => {
      const user = await client.query(`INSERT INTO users(organization_id,name,email,password_hash,role)
        VALUES($1,$2,$3,$4,$5) RETURNING id,name,email,role`, [req.user.organization_id, name, String(email).toLowerCase(), hash, role]);
      const employee = await client.query(`INSERT INTO employees(organization_id,user_id,forwarding_phone)
        VALUES($1,$2,$3) RETURNING *`, [req.user.organization_id, user.rows[0].id, forwardingPhone || null]);
      return { user: user.rows[0], employee: employee.rows[0] };
    });
    await audit(req.user.organization_id, req.user.id, "employee.created", { employeeId: result.employee.id, email: result.user.email });
    res.status(201).json({ ok: true, ...result });
  } catch (error) { next(error); }
});
app.patch("/api/admin/employees/:id", auth, requireRole("owner", "admin"), async (req, res, next) => {
  try {
    const fields = req.body || {};
    const result = await query(`UPDATE employees SET
      forwarding_phone=COALESCE($3,forwarding_phone),
      phone_verified=CASE WHEN $3 IS NOT NULL AND $3 IS DISTINCT FROM forwarding_phone THEN false ELSE COALESCE($4,phone_verified) END,
      phone_approved=CASE WHEN $3 IS NOT NULL AND $3 IS DISTINCT FROM forwarding_phone THEN false ELSE COALESCE($5,phone_approved) END,
      active=COALESCE($6,active),
      busy=COALESCE($7,busy)
      WHERE id=$1 AND organization_id=$2 RETURNING *`,
      [req.params.id, req.user.organization_id, fields.forwardingPhone, fields.phoneVerified, fields.phoneApproved, fields.active, fields.busy]);
    if (!result.rowCount) return jsonError(res, 404, "Employee not found");
    await audit(req.user.organization_id, req.user.id, "employee.updated", { employeeId: req.params.id, fields: Object.keys(fields) });
    res.json({ ok: true, employee: result.rows[0] });
  } catch (error) { next(error); }
});
app.post("/api/me/duty", auth, requireRole("employee", "admin", "owner"), async (req, res, next) => {
  try {
    if (!req.user.employee_id) return jsonError(res, 400, "This account has no employee profile");
    const onDuty = Boolean(req.body?.onDuty);
    await transaction(async client => {
      await client.query("UPDATE employees SET on_duty=$1 WHERE id=$2 AND organization_id=$3", [onDuty, req.user.employee_id, req.user.organization_id]);
      if (onDuty) {
        await client.query("UPDATE shifts SET clock_out=now() WHERE employee_id=$1 AND clock_out IS NULL", [req.user.employee_id]);
        await client.query("INSERT INTO shifts(organization_id,employee_id) VALUES($1,$2)", [req.user.organization_id, req.user.employee_id]);
      } else {
        await client.query("UPDATE shifts SET clock_out=now() WHERE employee_id=$1 AND clock_out IS NULL", [req.user.employee_id]);
      }
    });
    await audit(req.user.organization_id, req.user.id, onDuty ? "shift.started" : "shift.ended");
    res.json({ ok: true, onDuty });
  } catch (error) { next(error); }
});

app.post("/api/appointments", auth, async (req, res, next) => {
  try {
    const { employeeId, customerName, customerPhone, scheduledAt, notes } = req.body || {};
    if (!customerName || !scheduledAt) return jsonError(res, 400, "Customer name and scheduled time are required");
    const assignedEmployeeId = employeeId || req.user.employee_id || null;
    if (req.user.role === "employee" && assignedEmployeeId !== req.user.employee_id) return jsonError(res, 403, "Employees may only create appointments assigned to themselves");
    if (assignedEmployeeId) {
      const employee = await query("SELECT id FROM employees WHERE id=$1 AND organization_id=$2 AND active=true", [assignedEmployeeId, req.user.organization_id]);
      if (!employee.rowCount) return jsonError(res, 400, "Assigned employee is not active in this organization");
    }
    const result = await query(`INSERT INTO appointments(organization_id,employee_id,customer_name,customer_phone,scheduled_at,notes)
      VALUES($1,$2,$3,$4,$5,$6) RETURNING *`, [req.user.organization_id, assignedEmployeeId, customerName, customerPhone || null, scheduledAt, notes || null]);
    await audit(req.user.organization_id, req.user.id, "appointment.created", { appointmentId: result.rows[0].id });
    res.status(201).json({ ok: true, appointment: result.rows[0] });
  } catch (error) { next(error); }
});

async function routeInbound(organizationId, callerPhone, providerCallId) {
  return transaction(async client => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [String(providerCallId)]);
    const settingsResult = await client.query("SELECT * FROM organization_settings WHERE organization_id=$1 FOR UPDATE", [organizationId]);
    const settings = settingsResult.rows[0];
    if (!settings) throw new Error("Organization settings missing");
    const existing = await client.query(`SELECT c.*,e.forwarding_phone FROM calls c LEFT JOIN employees e ON e.id=c.employee_id AND e.organization_id=c.organization_id AND e.active=true AND e.on_duty=true AND e.phone_verified=true AND e.phone_approved=true WHERE c.organization_id=$1 AND c.provider_call_id=$2 FOR UPDATE OF c`, [organizationId, providerCallId]);
    if (existing.rowCount) {
      const call = existing.rows[0];
      if (call.status === "routing" && call.employee_id && call.forwarding_phone) return { mode: "route", call, employee: { id: call.employee_id, phone: call.forwarding_phone }, ringSeconds: settings.ring_seconds, maxAttempts: settings.max_attempts, replay: true };
      return { mode: call.status === "after_hours" ? "after_hours" : "overflow", call, message: call.metadata?.message, overflow: settings.overflow_action, replay: true };
    }
    if (!isWithinBusinessHours(new Date(), settings.timezone || "America/Phoenix", settings.business_hours, settings.closed_override)) {
      const call = await client.query(`INSERT INTO calls(organization_id,provider_call_id,caller_phone,status,metadata)
        VALUES($1,$2,$3,'after_hours',$4) ON CONFLICT(provider_call_id) DO UPDATE SET metadata=EXCLUDED.metadata RETURNING *`,
        [organizationId, providerCallId, callerPhone, { message: settings.after_hours_message }]);
      return { mode: "after_hours", call: call.rows[0], message: settings.after_hours_message, overflow: settings.overflow_action };
    }
    const employees = await client.query(`SELECT * FROM employees WHERE organization_id=$1 AND active=true
      AND on_duty=true AND busy=false AND phone_verified=true AND phone_approved=true AND forwarding_phone IS NOT NULL FOR UPDATE SKIP LOCKED`, [organizationId]);
    const selected = chooseEmployee(employees.rows, normalizeStrategy(settings.routing_strategy), settings.route_cursor);
    if (!selected) {
      const call = await client.query(`INSERT INTO calls(organization_id,provider_call_id,caller_phone,status)
        VALUES($1,$2,$3,'overflow') ON CONFLICT(provider_call_id) DO UPDATE SET status='overflow' RETURNING *`, [organizationId, providerCallId, callerPhone]);
      return { mode: "overflow", call: call.rows[0], overflow: settings.overflow_action };
    }
    await client.query("UPDATE employees SET busy=true,routed_calls=routed_calls+1,last_routed_at=now() WHERE id=$1", [selected.id]);
    await client.query("UPDATE organization_settings SET route_cursor=route_cursor+1,updated_at=now() WHERE organization_id=$1", [organizationId]);
    const call = await client.query(`INSERT INTO calls(organization_id,employee_id,provider_call_id,caller_phone,status)
      VALUES($1,$2,$3,$4,'routing') ON CONFLICT(provider_call_id) DO UPDATE SET employee_id=EXCLUDED.employee_id,status='routing' RETURNING *`,
      [organizationId, selected.id, providerCallId, callerPhone]);
    return { mode: "route", call: call.rows[0], employee: { id: selected.id, phone: selected.forwarding_phone }, ringSeconds: settings.ring_seconds, maxAttempts: settings.max_attempts };
  });
}

app.post("/api/webhooks/telephony/inbound", async (req, res, next) => {
  try {
    const authorization = webhookAuthorized(req);
    if (!authorization.ok) return jsonError(res, authorization.status, authorization.error);
    const { organizationId, callerPhone, providerCallId } = req.body || {};
    if (!organizationId || !providerCallId) return jsonError(res, 400, "organizationId and providerCallId are required");
    const route = await routeInbound(organizationId, callerPhone || null, providerCallId);
    res.json({ ok: true, ...route });
  } catch (error) { next(error); }
});

app.post("/api/webhooks/telephony/status", async (req, res, next) => {
  try {
    const authorization = webhookAuthorized(req);
    if (!authorization.ok) return jsonError(res, authorization.status, authorization.error);
    const { providerCallId, status } = req.body || {};
    if (!providerCallId || !status) return jsonError(res, 400, "providerCallId and status are required");
    if (!isValidCallStatus(status)) return jsonError(res, 400, "Unsupported call status");
    const result = await query(`UPDATE calls SET status=$2,answered_at=CASE WHEN $2='answered' THEN now() ELSE answered_at END,
      ended_at=CASE WHEN $2 IN ('completed','failed','busy','no_answer','canceled') THEN now() ELSE ended_at END
      WHERE provider_call_id=$1 RETURNING organization_id,employee_id`, [providerCallId, status]);
    if (!result.rowCount) return jsonError(res, 404, "Call not found");
    if (isTerminalCallStatus(status) && result.rows[0].employee_id) await query("UPDATE employees SET busy=false WHERE id=$1 AND organization_id=$2", [result.rows[0].employee_id, result.rows[0].organization_id]);
    res.json({ ok: true });
  } catch (error) { next(error); }
});

app.use((req, res) => jsonError(res, 404, "Route not found"));
app.use((error, _req, res, _next) => {
  console.error(error);
  const message = process.env.NODE_ENV === "production" ? "Internal server error" : error.message;
  jsonError(res, 500, message);
});

if (process.env.NODE_ENV !== "test") {
  app.listen(PORT, "0.0.0.0", () => console.log(`CallFlow Command listening on ${PORT}`));
}

export { app, passwordHash, passwordValid, routeInbound };
