// Feature 3 prompts: a player's own client rolls (so 3D dice show); the GM can take over with "Roll for them".
import { MODULE_ID } from "./main.js";

const L = (key, data) => data ? game.i18n.format(`BG3FLOW.${key}`, data) : game.i18n.localize(`BG3FLOW.${key}`);

let socket = null;

/** Called from main.js on socketlib.ready. `startEncounter` is passed in to avoid a circular import. */
export function registerSockets(s, { startEncounter }) {
  socket = s;
  s.register("promptInitiative", async (combatId, combatantId) => {
    // By id, not game.combat: the player may be viewing another scene or combat.
    const combat = game.combats.get(combatId), c = combat?.combatants.get(combatantId);
    if (!c) return null;
    await combat.rollInitiative([combatantId], { messageMode: "publicroll" });
    return c.initiative ?? null;
  });
  s.register("startEncounter", (sceneId, groupId) => startEncounter(sceneId, groupId));
  // Physician's Touch: a player's monk ends a condition on a creature it does not own. Only these statuses, whatever is asked.
  s.register("endConditions", async (actorUuid, statuses) => {
    const actor = await fromUuid(actorUuid), ok = (statuses ?? []).filter((x) => ["blinded", "deafened", "paralyzed", "poisoned", "stunned", "dead"].includes(x));
    const ids = [...(actor?.effects ?? [])].filter((e) => ok.some((x) => e.statuses?.has?.(x))).map((e) => e.id);
    if (ids.length) await actor.deleteEmbeddedDocuments("ActiveEffect", ids);
  });
  // feats.js: a yes or no on the reactor's client (30 s, then no), and what the attacker's client may not do to a sheet it does not own.
  s.register("confirm", async (title, text) => {
    let timer;
    const r = await foundry.applications.api.DialogV2.wait({
      window: { title }, content: `<p>${foundry.utils.escapeHTML(text)}</p>`, rejectClose: false,
      buttons: [{ action: "yes", label: L("Feats.Yes") }, { action: "no", label: L("Feats.No"), default: true }],
      render: (ev, dialog) => { timer = setTimeout(() => dialog.close(), 30000); }
    });
    clearTimeout(timer);
    return r === "yes";
  });
  s.register("spend", async (actorUuid, itemUuid) => {
    await globalThis.MidiQOL?.setReactionUsed?.(await fromUuid(actorUuid));
    const item = itemUuid ? await fromUuid(itemUuid) : null;
    if (parseInt(item?.system?.uses?.max) > 0) await item.update({ "system.uses.spent": (item.system.uses.spent ?? 0) + 1 });
  });
  s.register("moveToken", async (uuid, to, action) => {
    const doc = await fromUuid(uuid);
    await doc?.move?.([{ x: to.x, y: to.y, elevation: doc.elevation ?? 0, action }], { showRuler: false });
  });
  s.register("prone", async (actorUuid) => (await fromUuid(actorUuid))?.toggleStatusEffect("prone", { active: true }));
  s.register("shieldSave", async (actorUuid, bonus) => {
    const actor = await fromUuid(actorUuid), old = [...(actor?.effects ?? [])].filter((e) => e.flags?.[MODULE_ID]?.shieldSave).map((e) => e.id);
    if (old.length) await actor.deleteEmbeddedDocuments("ActiveEffect", old);
    if (actor && bonus > 0) await actor.createEmbeddedDocuments("ActiveEffect", [{ name: "Shield Master", img: "icons/svg/shield.svg", transfer: false, duration: { value: 1, units: "rounds" },
      system: { changes: [{ key: "system.abilities.dex.save.roll.bonus", type: "add", value: `+ ${Number(bonus)}`, priority: 20 }] }, flags: { [MODULE_ID]: { shieldSave: true } } }]);
  });
  s.register("tokenUpdate", async (uuid, update) => { const doc = await fromUuid(uuid); return doc?.update?.(update); }); // light spells: a player lighting a token it does not own
  // Cloud Rune: the holder's owner (or the GM) chooses where the attack goes, 30 s, then Pass. Returns a token uuid or null.
  s.register("cloudRune", async (data) => {
    const title = L("Runes.Ask", { reactor: data.reactor, attacker: data.attacker, target: data.target });
    let timer;
    const r = await foundry.applications.api.DialogV2.wait({
      window: { title: L("Runes.Title") }, content: `<p>${foundry.utils.escapeHTML(title)}</p>`,
      buttons: [...data.choices.map((c, i) => ({ action: `c${i}`, label: c.name, callback: () => c.uuid })), { action: "pass", label: L("Runes.Pass"), default: true, callback: () => null }],
      rejectClose: false,
      render: (ev, dialog) => { timer = setTimeout(() => dialog.close(), 30000); }
    });
    clearTimeout(timer);
    return typeof r === "string" ? r : null;
  });
  s.register("createAmbientLight", (sceneId, data) => game.scenes.get(sceneId)?.createEmbeddedDocuments("AmbientLight", [data])); // Daylight on a point by a player
  // Piece 4c: the Tunnel Fighter stance's reaction at the triggers Gambit does not cover, on the PC owner's client (3D dice show there). 30 s, then Pass.
  s.register("tunnelFighter", async (actorUuid, activityUuid, targetUuid) => {
    const activity = fromUuidSync(activityUuid);
    if (!activity) return { hit: false };
    const title = L("Autopilot.TunnelFighter.Title", { name: activity.actor?.name ?? fromUuidSync(actorUuid)?.name ?? "", target: fromUuidSync(targetUuid)?.name ?? "" });
    let timer;
    const r = await foundry.applications.api.DialogV2.wait({
      window: { title }, content: `<p>${foundry.utils.escapeHTML(title)}</p>`,
      buttons: [
        { action: "attack", label: L("Autopilot.TunnelFighter.Attack"), default: true, callback: () => "attack" },
        { action: "pass", label: L("Autopilot.TunnelFighter.Pass"), callback: () => "pass" }
      ],
      rejectClose: false,
      render: (ev, dialog) => { timer = setTimeout(() => dialog.close(), 30000); }
    });
    clearTimeout(timer);
    return r === "attack" ? tunnelFighterAttack(activityUuid, targetUuid) : { hit: false };
  });
}

/** One melee attack of the PC on the monster through Midi, with no reaction check (the stance needs none). `{ hit }` from the workflow. */
export async function tunnelFighterAttack(activityUuid, targetUuid) {
  const activity = fromUuidSync(activityUuid);
  if (!activity) return { hit: false };
  const wf = await MidiQOL.completeActivityUse(activity, { midiOptions: { targetUuids: [targetUuid], ignoreUserTargets: true, proceedChecks: { checkAoO: false } } }, { configure: false });
  return { hit: (wf?.hitTargets?.size ?? 0) > 0 };
}
export const promptTunnelFighter = (userId, actorUuid, activityUuid, targetUuid) => socket.executeAsUser("tunnelFighter", userId, actorUuid, activityUuid, targetUuid);

export const promptInitiative = (userId, combatId, combatantId) => socket.executeAsUser("promptInitiative", userId, combatId, combatantId);
export const askGmToStart = (sceneId, groupId) => socket.executeAsGM("startEncounter", sceneId, groupId);
/** Ask the Cloud Rune holder's owner (`userId`), or the GM when nobody owning it is connected. */
export const promptCloudRune = (userId, data) => (userId ? socket.executeAsUser("cloudRune", userId, data) : socket.executeAsGM("cloudRune", data));
/** Ask `userId`, or the GM when nobody owning the actor is connected. */
export const confirmFor = (userId, title, text) => (userId ? socket.executeAsUser("confirm", userId, title, text) : socket.executeAsGM("confirm", title, text));
export const spendAsGm = (actorUuid, itemUuid = null) => socket.executeAsGM("spend", actorUuid, itemUuid);
export const moveAsGm = (uuid, to, action) => socket.executeAsGM("moveToken", uuid, to, action);
export const proneAsGm = (actorUuid) => socket.executeAsGM("prone", actorUuid);
export const shieldSaveAsGm = (actorUuid, bonus) => socket.executeAsGM("shieldSave", actorUuid, bonus);
export const endConditionsAsGm = (actorUuid, statuses) => socket.executeAsGM("endConditions", actorUuid, statuses);
export const tokenUpdateAsGm = (uuid, update) => socket.executeAsGM("tokenUpdate", uuid, update);
export const ambientLightAsGm = (sceneId, data) => socket.executeAsGM("createAmbientLight", sceneId, data);

/** First connected non-GM owner of a document, or null. */
export const activeOwner = (doc) => game.users.find((u) => u.active && !u.isGM && doc.testUserPermission(u, "OWNER")) ?? null;

/** Local dialog: roll the skill publicly, or type a value. null when closed or left empty. */
export async function rollOrType({ actor, skill }) {
  if (!actor) return null;
  const label = CONFIG.DND5E?.skills?.[skill]?.label ?? skill;
  const r = await foundry.applications.api.DialogV2.wait({
    window: { title: `${L("Hide.Title")}: ${label}` },
    content: `<p>${L("Hide.Value")}</p><input type="number" name="value" autofocus>`,
    buttons: [
      { action: "roll", label: L("Hide.Roll"), default: true,
        callback: async () => (await actor.rollSkill({ skill }, { configure: false }, { rollMode: "publicroll" }))?.[0]?.total ?? null },
      { action: "use", label: L("Hide.Use"),
        callback: (ev, button) => { const raw = button.form.elements.value.value; return raw === "" ? null : Number(raw); } }
    ],
    rejectClose: false
  });
  return typeof r === "number" && Number.isFinite(r) ? r : null;
}

/** Wait for a player's answer while the GM sees a dialog whose single button runs `fallback` instead. Dismissing it (X) also falls back. */
export async function awaitOrGm(promise, { title, label }, fallback) {
  let dialog, done = false, taken = false;
  const gm = new Promise((resolve) => {
    const take = () => { if (done) return; done = taken = true; resolve(fallback()); }; // button and close both land here: once
    dialog = new foundry.applications.api.DialogV2({
      window: { title }, content: `<p>${title}</p>`,
      buttons: [{ action: "gm", label, callback: take }]
    });
    dialog.addEventListener("close", take);
  });
  dialog.render({ force: true });
  // Once the GM took over, the player's prompt is closed and resolves null: that answer is not the one we want.
  try { return await Promise.race([promise.then((v) => (taken ? gm : v)), gm]); }
  finally { done = true; await dialog.close(); }
}
