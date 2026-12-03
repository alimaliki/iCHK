import { createHash } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { governorateAliases, normalizeGovernorateText } from "../src/governorateAliases.js";

const usernameEmail = (username) => `${username}@teams.wasla.invalid`;
const isValidId = (value) => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);

function respond(res, status, body) {
  res.status(status).json(body);
}

function errorResponse(error) {
  const code = error?.code || "";
  if (code === "team_name_exists") {
    return { status: 409, body: { code: "functions/team-name-exists", error: "A team with that name already exists." } };
  }
  if (code === "23505" || code === "email_exists" || code === "auth/email_exists") {
    return { status: 409, body: { code: "functions/already-exists", error: "That username is already taken." } };
  }
  if (code === "functions/invalid-argument") {
    return { status: 400, body: { code, error: error.message } };
  }
  if (code === "functions/failed-precondition") {
    return { status: 409, body: { code, error: error.message } };
  }
  if (code === "42501" || code === "permission-denied") {
    return { status: 403, body: { code: "functions/permission-denied", error: "Only shift supervisors can perform this action." } };
  }
  if (code === "PGRST116") {
    return { status: 404, body: { code: "functions/not-found", error: "The requested record does not exist." } };
  }
  console.error("Supabase admin operation failed.", error);
  return { status: 500, body: { code: "functions/internal", error: "The admin operation could not be completed." } };
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return respond(res, 405, { error: "Method not allowed." });
  }

  const url = process.env.SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const syncSecret = process.env.FMS_SYNC_SECRET;
  if (!url || !serviceRoleKey) {
    return respond(res, 503, { code: "functions/internal", error: "Server-side Supabase settings are missing." });
  }

  const authorization = req.headers.authorization || "";
  const accessToken = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  const admin = createClient(url, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  let supervisorId;
  if (syncSecret && accessToken === syncSecret) {
    const { data: syncProfile, error: syncProfileError } = await admin
      .from("profiles")
      .select("id")
      .eq("role", "supervisor")
      .limit(1)
      .maybeSingle();
    if (syncProfileError) return respond(res, 500, { error: "Could not resolve the FMS sync supervisor." });
    if (!syncProfile?.id) return respond(res, 503, { error: "No supervisor account is available for FMS sync." });
    supervisorId = syncProfile.id;
  } else {
    if (!accessToken) return respond(res, 401, { error: "Sign in first." });
    const { data: userData, error: authError } = await admin.auth.getUser(accessToken);
    if (authError || !userData.user) return respond(res, 401, { error: "Sign in first." });
    const { data: profile, error: profileError } = await admin
      .from("profiles")
      .select("role")
      .eq("id", userData.user.id)
      .maybeSingle();
    if (profileError) return respond(res, 500, { error: "Could not verify supervisor permissions." });
    if (profile?.role !== "supervisor") {
      return respond(res, 403, { code: "functions/permission-denied", error: "Only shift supervisors can perform this action." });
    }
    supervisorId = userData.user.id;
  }

  const { operation, ...input } = req.body || {};
  try {
    let result;
    if (operation === "createTeam") {
      result = await createTeam(admin, supervisorId, input);
    } else if (operation === "createTeamAccount") {
      result = await createTeamAccount(admin, supervisorId, input);
    } else if (operation === "importFmsCase") {
      result = await importFmsCase(admin, supervisorId, input.case);
    } else if (operation === "updateTeamAccount") {
      result = await updateTeam(admin, input);
    } else if (operation === "setTeamAvailability") {
      result = await setAvailability(admin, input);
    } else if (operation === "deleteTask") {
      result = await deleteTask(admin, input);
    } else if (operation === "deleteTeamAccount") {
      result = await deleteTeam(admin, input);
    } else {
      return respond(res, 400, { code: "functions/invalid-argument", error: "Unknown admin operation." });
    }
    return respond(res, 200, result);
  } catch (error) {
    const mapped = errorResponse(error);
    return respond(res, mapped.status, mapped.body);
  }
}

export async function importFmsCase(admin, supervisorId, input) {
  const invalidCase = (message) => {
    const error = new Error(message);
    error.code = "functions/invalid-argument";
    return error;
  };
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw invalidCase("Provide valid FMS case details.");
  }

  const readText = (value, label, maxLength, fallback = "") => {
    const text = value == null ? fallback : String(value).trim();
    if (text.length > maxLength) throw invalidCase(`${label} is too long.`);
    return text;
  };
  const src = readText(input.src, "Case ID", 100);
  if (!/^[A-Za-z0-9-]{1,100}$/.test(src)) {
    throw invalidCase("Provide a valid case ID.");
  }

  const { data: existing, error: existingError } = await admin
    .from("tasks")
    .select("id,status")
    .ilike("src", src)
    .limit(1)
    .maybeSingle();
  if (existingError) throw existingError;
  const fmsUrlValue = readText(input.taskUrl || input.fms_id, "FMS URL", 2048);
  let fmsId = "";
  if (/^https?:\/\//i.test(fmsUrlValue)) {
    let fmsUrl;
    try {
      fmsUrl = new URL(fmsUrlValue);
    } catch {
      throw invalidCase("Provide a valid FMS task URL.");
    }
    if (fmsUrl.origin !== "https://msp.go2field.iq" ||
        !/^\/task\/[a-z0-9-]+\/?$/i.test(fmsUrl.pathname)) {
      throw invalidCase("The FMS URL must link to an FMS task.");
    }
    fmsId = fmsUrl.href;
  }

  const region = readText(input.region, "Region", 120, "Nasria") || "Nasria";
  const governorate = Object.entries(governorateAliases).find(([, aliases]) =>
    aliases.some((alias) => normalizeGovernorateText(alias) === normalizeGovernorateText(region))
  )?.[0] || "DQ";

  const caseCreatedAtValue = input.created_at || input.case_created_at;
  const caseCreatedAt = caseCreatedAtValue ? new Date(caseCreatedAtValue) : null;
  if (caseCreatedAt && Number.isNaN(caseCreatedAt.getTime())) {
    throw invalidCase("Provide a valid case creation date.");
  }

  if (existing) {
    const reopenData = {
      title: `SRC ${src}`,
      description: readText(input.description, "Description", 2000),
      fms_id: fmsId,
      department: readText(input.department, "Department", 120, "Support") || "Support",
      region,
      fdt: readText(input.fdt, "FDT", 120),
      efu: readText(input.efu, "EFU", 80, "0") || "0",
      maintenance: readText(input.maintenance, "Maintenance", 120),
      case_status: readText(input.case_status || input.status, "Case status", 120, "Last Mile") || "Last Mile",
      escalation: readText(input.escalation, "Escalation", 120, "Open") || "Open",
      gr_request: input.gr_request === true || /^yes$/i.test(String(input.gr_request || "")) ? "yes" : "no",
      case_created_at: caseCreatedAt?.toISOString() || null,
      location: region,
      governorates: [governorate],
      governorate,
    };
    if (existing.status !== "open") {
      reopenData.status = "open";
      reopenData.archived = false;
      reopenData.check_status = "none";
      reopenData.closed_at = null;
    }
    const { error: reopenError } = await admin
      .from("tasks")
      .update(reopenData)
      .eq("id", existing.id);
    if (reopenError) throw reopenError;
    return { alreadyExists: true, reopened: existing.status !== "open", taskId: existing.id };
  }

  const taskNumber = `FMS-${createHash("sha256").update(src.toLowerCase()).digest("hex").slice(0, 32).toUpperCase()}`;
  const { data, error } = await admin.from("tasks").insert({
    id: taskNumber,
    task_number: taskNumber,
    title: `SRC ${src}`,
    description: readText(input.description, "Description", 2000),
    src,
    fms_id: fmsId,
    department: readText(input.department, "Department", 120, "Support") || "Support",
    region,
    fdt: readText(input.fdt, "FDT", 120),
    efu: readText(input.efu, "EFU", 80, "0") || "0",
    maintenance: readText(input.maintenance, "Maintenance", 120),
    case_status: readText(input.case_status || input.status, "Case status", 120, "Last Mile") || "Last Mile",
    escalation: readText(input.escalation, "Escalation", 120, "Open") || "Open",
    gr_request: input.gr_request === true || /^yes$/i.test(String(input.gr_request || "")) ? "yes" : "no",
    case_created_at: caseCreatedAt?.toISOString() || null,
    location: region,
    governorates: [governorate],
    governorate,
    team_id: null,
    team_name: null,
    status: "open",
    check_status: "none",
    created_by: supervisorId,
  }).select("id").single();
  if (error?.code === "23505") {
    const { data: duplicate, error: duplicateError } = await admin
      .from("tasks")
      .select("id")
      .ilike("src", src)
      .limit(1)
      .maybeSingle();
    if (duplicateError) throw duplicateError;
    if (duplicate) return { alreadyExists: true, taskId: duplicate.id };
  }
  if (error) throw error;
  return { imported: true, taskId: data.id };
}

async function createTeamAccount(admin, supervisorId, input) {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  const username = typeof input.username === "string" ? input.username.trim().toLowerCase() : "";
  const password = typeof input.password === "string" ? input.password : "";
  if (!name || name.length > 80 || !/^[a-z0-9._-]{3,32}$/.test(username)
    || password.length < 8 || password.length > 128) {
    const error = new Error("Provide a valid crew name, username, and password.");
    error.code = "functions/invalid-argument";
    throw error;
  }

  const { data: existing, error: existingError } = await admin
    .from("teams")
    .select("id")
    .eq("username", username)
    .maybeSingle();
  if (existingError) throw existingError;
  if (existing) {
    const error = new Error("That username is already taken.");
    error.code = "23505";
    throw error;
  }

  const { data: accountData, error: accountError } = await admin.auth.admin.createUser({
    email: usernameEmail(username),
    password,
    email_confirm: true,
    user_metadata: { display_name: name },
  });
  if (accountError) throw accountError;

  let teamId;
  try {
    const { data: team, error: teamError } = await admin.from("teams").insert({
      name,
      username,
      account_uid: accountData.user.id,
      created_by: supervisorId,
    }).select("id").single();
    if (teamError) throw teamError;
    teamId = team.id;
    const { error: profileError } = await admin.from("profiles").insert({
      id: accountData.user.id,
      email: usernameEmail(username),
      username,
      role: "team",
      team_id: teamId,
      team_name: name,
    });
    if (profileError) throw profileError;
  } catch (error) {
    if (teamId) {
      const { error: teamRollbackError } = await admin.from("teams").delete().eq("id", teamId);
      if (teamRollbackError) console.error("Could not roll back the created Supabase team.", teamRollbackError);
    }
    const { error: rollbackError } = await admin.auth.admin.deleteUser(accountData.user.id);
    if (rollbackError) console.error("Could not roll back the created Supabase account.", rollbackError);
    throw error;
  }
  return { teamId, username };
}

async function createTeam(admin, supervisorId, input) {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  const shift = input.shift;
  if (!name || name.length > 80 || !["morning", "evening", "night"].includes(shift)) {
    const error = new Error("Provide a valid team name and shift.");
    error.code = "functions/invalid-argument";
    throw error;
  }

  await assertTeamNameAvailable(admin, name);

  const { data, error } = await admin.from("teams").insert({
    name,
    username: null,
    availability: "ready",
    shift,
    created_by: supervisorId,
  }).select("id").single();
  if (error) throw error;
  return { teamId: data.id };
}

async function updateTeam(admin, input) {
  const { teamId, name, password, shift } = input;
  const nextName = typeof name === "string" ? name.trim() : "";
  if (!isValidId(teamId) || !nextName || nextName.length > 80
    || !["morning", "evening", "night"].includes(shift)
    || (password && (typeof password !== "string" || password.length < 8 || password.length > 128))) {
    const error = new Error("Provide a valid team name, shift, and optional password.");
    error.code = "functions/invalid-argument";
    throw error;
  }
  const { data: team, error: teamError } = await admin.from("teams")
    .select("account_uid").eq("id", teamId).maybeSingle();
  if (teamError) throw teamError;
  if (!team) {
    const error = new Error("The team does not exist.");
    error.code = "PGRST116";
    throw error;
  }
  await assertTeamNameAvailable(admin, nextName, teamId);
  if (team.account_uid) {
    const { error } = await admin.auth.admin.updateUserById(team.account_uid, {
      user_metadata: { display_name: nextName },
      ...(password ? { password } : {}),
    });
    if (error) throw error;
  }
  const { error: updateTeamError } = await admin.from("teams").update({
    name: nextName,
    shift,
    updated_at: new Date().toISOString(),
  }).eq("id", teamId);
  if (updateTeamError) throw updateTeamError;
  const { error: updateProfilesError } = await admin.from("profiles").update({ team_name: nextName }).eq("team_id", teamId);
  if (updateProfilesError) throw updateProfilesError;
  const { error: updateTasksError } = await admin.from("tasks").update({ team_name: nextName }).eq("team_id", teamId);
  if (updateTasksError) throw updateTasksError;
  return { updated: true };
}

async function assertTeamNameAvailable(admin, name, exceptTeamId) {
  const { data: teams, error } = await admin.from("teams").select("id,name");
  if (error) throw error;
  if (teams.some((team) => team.id !== exceptTeamId
    && team.name.trim().toLocaleLowerCase() === name.toLocaleLowerCase())) {
    const duplicate = new Error("A team with that name already exists.");
    duplicate.code = "team_name_exists";
    throw duplicate;
  }
}

async function setAvailability(admin, input) {
  if (!isValidId(input.teamId) || !["ready", "busy", "off-shift"].includes(input.availability)) {
    const error = new Error("A team ID and valid shift availability are required.");
    error.code = "functions/invalid-argument";
    throw error;
  }
  const { data, error } = await admin.from("teams")
    .update({ availability: input.availability, updated_at: new Date().toISOString() })
    .eq("id", input.teamId).select("id").maybeSingle();
  if (error) throw error;
  if (!data) {
    const missing = new Error("The team does not exist.");
    missing.code = "PGRST116";
    throw missing;
  }
  return { updated: true, availability: input.availability };
}

async function deleteTask(admin, input) {
  if (!isValidId(input.taskId)) {
    const error = new Error("A task ID is required.");
    error.code = "functions/invalid-argument";
    throw error;
  }
  const { data, error } = await admin.from("tasks").delete().eq("id", input.taskId).select("id").maybeSingle();
  if (error) throw error;
  if (!data) {
    const missing = new Error("The task does not exist.");
    missing.code = "PGRST116";
    throw missing;
  }
  return { deleted: true };
}

async function deleteTeam(admin, input) {
  const { teamId, mode, targetTeamId } = input;
  if (!isValidId(teamId) || !["empty", "reassign", "cascade"].includes(mode)) {
    const error = new Error("Choose a valid team deletion option.");
    error.code = "functions/invalid-argument";
    throw error;
  }
  const { data: team, error: teamError } = await admin.from("teams")
    .select("account_uid").eq("id", teamId).maybeSingle();
  if (teamError) throw teamError;
  if (!team) {
    const missing = new Error("The team does not exist.");
    missing.code = "PGRST116";
    throw missing;
  }
  const { data: tasks, error: taskError } = await admin.from("tasks")
    .select("id").eq("team_id", teamId);
  if (taskError) throw taskError;
  if (mode === "empty" && tasks.length) {
    const blocked = new Error("Reassign or delete this team's tasks first.");
    blocked.code = "functions/failed-precondition";
    throw blocked;
  }
  if (mode === "reassign") {
    if (!isValidId(targetTeamId) || targetTeamId === teamId) {
      const error = new Error("Choose another team for reassignment.");
      error.code = "functions/invalid-argument";
      throw error;
    }
    const { data: target, error: targetError } = await admin.from("teams")
      .select("name").eq("id", targetTeamId).maybeSingle();
    if (targetError) throw targetError;
    if (!target) {
      const missing = new Error("The destination team does not exist.");
      missing.code = "PGRST116";
      throw missing;
    }
    const { error } = await admin.from("tasks").update({
      team_id: targetTeamId,
      team_name: target.name,
    }).eq("team_id", teamId);
    if (error) throw error;
  } else if (mode === "cascade") {
    const { error } = await admin.from("tasks").delete().eq("team_id", teamId);
    if (error) throw error;
  }

  if (team.account_uid) {
    const { error } = await admin.auth.admin.deleteUser(team.account_uid);
    if (error && error.code !== "user_not_found") throw error;
  }
  const { error } = await admin.from("teams").delete().eq("id", teamId);
  if (error) throw error;
  return { deleted: true, affectedTasks: tasks.length };
}
