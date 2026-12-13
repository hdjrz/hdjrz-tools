/**
 * License Key Lifecycle & Device Binding Service
 */
import { generateLicenseKey } from "../utils/crypto.js";
import { AppError, NotFoundError, UnauthorizedError, ForbiddenError } from "../utils/errors.js";
import { getSystemConfig, isVersionBelow, getEffectiveVersionForRole } from "./systemService.js";
import { logAuditEvent } from "./auditService.js";
import { removeAgentPresence, getActiveAgents } from "./agentService.js";

const SYSTEM_KEYS = new Set([
  "SYSTEM_CONFIG",
  "REMOTE_TEMPLATES",
  "TEMPLATE_DRAFT",
  "ACTIVE_AGENTS",
  "DEVICE_AGENTS",
  "ADMIN_PASSWORD",
  "AUDIT_LOGS",
  "ESCALATION_LIBRARY"
]);

/**
 * List all issued licenses (excluding internal system KV keys)
 */
export async function listLicenses(env) {
  const list = await env.LICENSES.list({ limit: 500 });
  const licenses = [];

  const activeMap = {};
  try {
    const activeList = await getActiveAgents(env);
    for (const a of activeList) {
      if (a && a.devId) activeMap[a.devId] = a;
    }
  } catch (e) {}

  let devMap = {};
  try {
    const rawDev = await env.LICENSES.get("DEVICE_AGENTS");
    if (rawDev) devMap = JSON.parse(rawDev);
  } catch (e) {}

  for (const item of list.keys) {
    if (SYSTEM_KEYS.has(item.name) || !item.name.startsWith("HDJRZ-")) continue;
    const raw = await env.LICENSES.get(item.name);
    let record = {
      key: item.name,
      role: "guest",
      owner: "—",
      deviceId: "",
      active: true,
      createdAt: null,
      usedAt: null
    };

    let parsed = null;
    try {
      parsed = JSON.parse(raw);
      if (typeof parsed === "object" && parsed !== null) {
        record = { ...record, ...parsed, key: item.name };
      } else if (typeof parsed === "string") {
        record.role = parsed;
      }
    } catch (e) {
      if (raw === "admin" || raw === "guest") record.role = raw;
    }

    // Auto-resolve Agent Name:
    // If owner is empty, '—', or default 'Agent',
    // look it up by deviceId from active online agents or persistent device map
    const boundDev = record.deviceId;
    let resolvedName = (record.owner && record.owner !== "—" && record.owner !== "Agent") ? record.owner : "";

    if (!resolvedName && boundDev) {
      if (activeMap[boundDev] && activeMap[boundDev].agent && activeMap[boundDev].agent !== "Agent") {
        resolvedName = activeMap[boundDev].agent;
      } else if (devMap[boundDev] && devMap[boundDev] !== "Agent") {
        resolvedName = devMap[boundDev];
      }
    }

    if (resolvedName) {
      record.owner = resolvedName;
      // Auto-heal KV record so it's permanently saved on the license key
      if (parsed && typeof parsed === "object" && parsed.owner !== resolvedName) {
        try {
          parsed.owner = resolvedName;
          await env.LICENSES.put(item.name, JSON.stringify(parsed));
        } catch (e) {}
      }
    }

    // Attach online status & client version
    if (boundDev && activeMap[boundDev]) {
      record.isOnline = true;
      record.clientVersion = activeMap[boundDev].version || "";
    } else {
      record.isOnline = false;
    }

    licenses.push(record);
  }

  return licenses;
}

/**
 * Create a new license key (HDJRZ-GUEST-xxxx-xxxx or HDJRZ-ADMIN-xxxx-xxxx)
 */
export async function createLicense(env, { role = "guest", owner = "Agent" } = {}, actor = "admin") {
  const normalizedRole = role === "admin" ? "admin" : "guest";
  const normalizedOwner = String(owner || "").trim() || "Agent";
  const newKey = generateLicenseKey(normalizedRole);

  const newRecord = {
    role: normalizedRole,
    owner: normalizedOwner,
    deviceId: "",
    active: true,
    createdAt: new Date().toISOString(),
    usedAt: null
  };

  await env.LICENSES.put(newKey, JSON.stringify(newRecord));

  await logAuditEvent(env, {
    action: "KEY_CREATED",
    actor,
    target: newKey,
    details: { role: normalizedRole, owner: normalizedOwner }
  });

  return { key: newKey, license: newRecord };
}

/**
 * Reset device binding (unlocking a key so user can switch devices)
 */
export async function resetDeviceBinding(env, key, actor = "admin") {
  const targetKey = String(key || "").trim();
  if (!targetKey) throw new AppError("License key is required", 400, "missing_key");

  const raw = await env.LICENSES.get(targetKey);
  if (!raw) throw new NotFoundError(`License key ${targetKey} not found`);

  let row = {};
  try { row = JSON.parse(raw); } catch (e) {}
  const prevDevice = row.deviceId || "";
  row.deviceId = "";
  await env.LICENSES.put(targetKey, JSON.stringify(row));

  await logAuditEvent(env, {
    action: "DEVICE_RESET",
    actor,
    target: targetKey,
    details: { previousDeviceId: prevDevice }
  });

  return { key: targetKey, message: `Device binding reset for ${targetKey}` };
}

/**
 * Toggle freeze / active status of a license key
 */
export async function toggleFreezeLicense(env, key, actor = "admin") {
  const targetKey = String(key || "").trim();
  if (!targetKey) throw new AppError("License key is required", 400, "missing_key");

  const raw = await env.LICENSES.get(targetKey);
  if (!raw) throw new NotFoundError(`License key ${targetKey} not found`);

  let row = {};
  try { row = JSON.parse(raw); } catch (e) {}
  row.active = row.active === false ? true : false;
  await env.LICENSES.put(targetKey, JSON.stringify(row));

  await logAuditEvent(env, {
    action: row.active ? "KEY_UNFROZEN" : "KEY_FROZEN",
    actor,
    target: targetKey,
    details: { active: row.active }
  });

  return {
    key: targetKey,
    active: row.active,
    message: `Key ${targetKey} is now ${row.active ? "Active" : "Frozen"}`
  };
}

/**
 * Permanently delete a license key
 */
export async function deleteLicense(env, key, actor = "admin") {
  const targetKey = String(key || "").trim();
  if (!targetKey) throw new AppError("License key is required", 400, "missing_key");

  const raw = await env.LICENSES.get(targetKey);
  if (!raw) throw new NotFoundError(`License key ${targetKey} not found`);

  await env.LICENSES.delete(targetKey);

  await logAuditEvent(env, {
    action: "KEY_DELETED",
    actor,
    target: targetKey
  });

  return { key: targetKey, message: `Key ${targetKey} deleted` };
}

/**
 * Update the owner / agent name of a license key
 */
export async function updateLicenseOwner(env, key, newOwner, actor = "admin") {
  const targetKey = String(key || "").trim();
  if (!targetKey) throw new AppError("License key is required", 400, "missing_key");

  const raw = await env.LICENSES.get(targetKey);
  if (!raw) throw new NotFoundError(`License key ${targetKey} not found`);

  let row = {};
  try { row = JSON.parse(raw); } catch (e) {}
  const prevOwner = row.owner || "—";
  row.owner = String(newOwner || "").trim() || "—";
  await env.LICENSES.put(targetKey, JSON.stringify(row));

  if (row.deviceId && row.owner !== "—") {
    try {
      let devMap = {};
      const rawDev = await env.LICENSES.get("DEVICE_AGENTS");
      if (rawDev) devMap = JSON.parse(rawDev);
      if (devMap[row.deviceId] !== row.owner) {
        devMap[row.deviceId] = row.owner;
        await env.LICENSES.put("DEVICE_AGENTS", JSON.stringify(devMap));
      }
    } catch (e) {}
  }

  await logAuditEvent(env, {
    action: "OWNER_UPDATED",
    actor,
    target: targetKey,
    details: { previousOwner: prevOwner, newOwner: row.owner }
  });

  return { key: targetKey, owner: row.owner };
}

/**
 * Activate, verify, or release a license key for a client device
 */
export async function activateOrVerifyLicense(env, { key = "", deviceId = "", action = "", version = "1.1.4", agent = "" } = {}) {
  const cleanKey = String(key || "").trim();
  const cleanDevice = String(deviceId || "").trim();
  const cleanVersion = String(version || "1.1.4").trim();
  const cleanAgent = String(agent || "").trim();

  if (!cleanKey || !cleanDevice) {
    throw new AppError("Missing license key or deviceId", 400, "missing");
  }

  const sysConfig = await getSystemConfig(env);
  if (sysConfig.killSwitch) {
    throw new ForbiddenError(sysConfig.killSwitchMessage || "hdjrzTools is temporarily disabled for emergency maintenance.", "kill_switch");
  }

  if (isVersionBelow(cleanVersion, sysConfig.minRequiredVersion)) {
    throw new AppError(
      `⚠️ Critical Update Required: Your script version (v${cleanVersion}) is obsolete. Please update to v${sysConfig.latestVersion}.`,
      426,
      "outdated_version"
    );
  }

  const raw = await env.LICENSES.get(cleanKey);
  if (!raw) {
    throw new UnauthorizedError("Invalid license key", "invalid");
  }

  let row = {};
  try {
    row = JSON.parse(raw);
  } catch (e) {
    if (typeof raw === "string" && (raw.trim() === "admin" || raw.trim() === "guest")) {
      row = { role: raw.trim(), deviceId: "", active: true };
    } else {
      throw new UnauthorizedError("Invalid license data", "invalid");
    }
  }

  if (typeof row !== "object" || row === null) {
    if (row === "admin" || row === "guest") {
      row = { role: row, deviceId: "", active: true };
    } else {
      throw new UnauthorizedError("Invalid license structure", "invalid");
    }
  }

  if (row.active === false) {
    throw new ForbiddenError("🚫 This license key has been deactivated or frozen by Admin.", "revoked");
  }

  const role = (row.role === "admin" || row === "admin") ? "admin" : "guest";
  const used = String(row.deviceId || "").trim();

  // Action: release device
  if (action === "release") {
    if (used && used !== cleanDevice && role !== "admin") {
      throw new ForbiddenError("Device mismatch for release", "already_used");
    }
    await env.LICENSES.put(cleanKey, JSON.stringify({ ...row, role, deviceId: "", isOnline: false }));
    await removeAgentPresence(env, { agent: cleanAgent || row.owner, devId: cleanDevice, key: cleanKey });
    await logAuditEvent(env, { action: "DEVICE_RELEASED", actor: cleanKey, target: cleanDevice });
    return { ok: true, role };
  }

  const targetLatest = getEffectiveVersionForRole(sysConfig, role);
  const verMeta = {
    latestVersion: targetLatest,
    adminLatestVersion: sysConfig.adminLatestVersion || sysConfig.latestVersion,
    agentLatestVersion: sysConfig.agentLatestVersion || sysConfig.latestVersion,
    releaseChannel: role === "admin" ? "admin" : "fleet",
    minRequiredVersion: sysConfig.minRequiredVersion,
    updateUrl: "https://hdjrz-license.rosechel05.workers.dev/script.user.js"
  };

  // Update agent name if supplied
  if (cleanAgent && cleanAgent !== "Agent") {
    row.owner = cleanAgent;
    try {
      let devMap = {};
      const rawDev = await env.LICENSES.get("DEVICE_AGENTS");
      if (rawDev) devMap = JSON.parse(rawDev);
      if (devMap[cleanDevice] !== cleanAgent) {
        devMap[cleanDevice] = cleanAgent;
        await env.LICENSES.put("DEVICE_AGENTS", JSON.stringify(devMap));
      }
    } catch (e) {}
  }

  // Master Admin: always allow login and re-bind device seamlessly
  if (role === "admin") {
    row.role = "admin";
    row.deviceId = cleanDevice;
    row.usedAt = new Date().toISOString();
    await env.LICENSES.put(cleanKey, JSON.stringify(row));
    return { ok: true, role: "admin", ...verMeta };
  }

  // First time activation (unbound key)
  if (!used) {
    row.role = role;
    row.deviceId = cleanDevice;
    row.usedAt = new Date().toISOString();
    await env.LICENSES.put(cleanKey, JSON.stringify(row));
    await logAuditEvent(env, { action: "KEY_BOUND", actor: cleanKey, target: cleanDevice });
    return { ok: true, role, ...verMeta };
  }

  // Already bound to this exact device
  if (used === cleanDevice) {
    if (cleanAgent && cleanAgent !== "Agent") {
      await env.LICENSES.put(cleanKey, JSON.stringify(row));
    }
    return { ok: true, role, ...verMeta };
  }

  // Already bound to another device
  throw new ForbiddenError("This license key is already bound to another device. Ask Admin to reset device binding.", "already_used");
}
