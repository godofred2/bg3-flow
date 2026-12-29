// Feature 2: BG3 turn flow. Consecutive same-side combatants share a turn; movement is locked off-turn
// and budgeted on-turn. Groups are derived from combat.turns on every call, never stored.
import { MODULE_ID, log, safe, safeSync } from "./main.js";
import { groupBySide, groupOf, jumpTurn, isGroupStart, speedLimit, canMove, isDominated, isHelpless } from "./rules.js";
import { isHolding } from "./grapple.js";
import { dashCost, payAction, turnStamp } from "./economy.js";

const L = (key, data) => data ? game.i18n.format(`BG3FLOW.${key}`, data) : game.i18n.localize(`BG3FLOW.${key}`);

const turnsOf = (combat) => combat.turns.map((c) => ({ id: c.id, side: c.token?.disposition ?? 0, defeated: !!c.isDefeated }));
const skipDefeated = (combat) => !!combat.settings?.skipDefeated;
const groupsOf = (combat) => groupBySide(turnsOf(combat));
const combatantFor = (combat, tokenId, sceneId) =>
  combat?.started ? combat.combatants.find((c) => c.tokenId === tokenId && c.sceneId === sceneId) ?? null : null;
const isDash = (combatant) => !!combatant.getFlag(MODULE_ID, "dash");
/** This round's Confusion roll on the combatant (run.js rolls it at the turn's start), or null. */
const confusionRoll = (c) => { const f = c?.getFlag(MODULE_ID, "confusion"); return f && f.round === game.combat?.round ? f.roll : null; };
// ponytail: Foundry 14 runs preMoveToken twice on a player client for one vetoed move(); drop the echo.
let lastWarn = { msg: "", at: 0 };
function warn(msg) {
  const now = Date.now();
  if (msg === lastWarn.msg && now - lastWarn.at < 500) return;
  lastWarn = { msg, at: now };
  ui.notifications.warn(msg);
}

/** Ids of the combatants that may act right now: the current one's group, or just the current one. */
export function activeIds(combat) {
  const cur = combat?.combatant;
  if (!cur) return new Set();
  const turns = turnsOf(combat);
  const g = groupOf(groupBySide(turns), cur.id);
  const dead = new Set(turns.filter((t) => t.defeated).map((t) => t.id));
  return new Set((g ? g.ids : [cur.id]).filter((id) => !dead.has(id))); // a defeated member acts no more: no marker, no circle, no autopilot
}

/** Stood up from Prone this very turn. The flag is the turn's stamp, so nobody has to clear it. */
export const stoodUp = (combatant) => { const s = combatant?.getFlag(MODULE_ID, "stood"); return !!s && s === turnStamp(); };

function limitFor(doc, combatant, action) {
  const type = CONFIG.DND5E?.movementTypes?.[action];
  const limit = speedLimit({
    speeds: doc.actor?.system?.attributes?.movement?.speeds,
    action, walkFallback: !type || !!type.walkFallback, dash: isDash(combatant)
  });
  const left = stoodUp(combatant) ? limit - limit / (isDash(combatant) ? 4 : 2) : limit; // stood up this turn: half the speed, once
  return isHolding(doc) ? left / 2 : left; // dragging a grappled creature: half speed
}

const waitsForAll = () => game.settings.get(MODULE_ID, "sharedTurnEnd") !== false;
const nameOf = (c) => c.token?.name ?? c.name;

/** Members of the active group the shared turn still waits for: alive, not flagged done, owned by a connected player (NPC allies and absent players are not waited for). */
export function waitingFor(combat) {
  return [...activeIds(combat)].map((id) => combat.combatants.find((c) => c.id === id))
    .filter((c) => c && !c.getFlag(MODULE_ID, "done") && (c.players ?? []).some((u) => u.active && !u.isGM));
}

/** End turn (the tracker or the HUD button): the user's members are done; a player is told who is left, the GM moves on at once.
 *  A player's last "done" reaches the lead GM through updateCombatant. Returns the members still waited for. */
export async function endTurn(combat, { nextTurn = () => combat.nextTurn() } = {}) {
  const own = (c) => game.user.isGM || c.isOwner; // the GM owns every token
  const waiting = waitingFor(combat), mine = waiting.filter(own), others = waiting.filter((c) => !own(c));
  for (const c of mine) await c.setFlag(MODULE_ID, "done", true);
  if (others.length) ui.notifications.info(L("Turns.Waiting", { names: others.map(nameOf).join(", ") }));
  else if (game.user.isGM) await nextTurn();
  return others;
}

let advancing = false;
/** updateCombatant (lead GM): the last player's "done" moves the pointer past the group. */
export async function onUpdateCombatant(combatant, changes, _options, _userId, { nextTurn } = {}) {
  if (!game.users.activeGM?.isSelf || !waitsForAll() || changes?.flags?.[MODULE_ID]?.done !== true) return;
  const combat = combatant.parent ?? game.combat;
  if (!combat?.started || advancing || !activeIds(combat).has(combatant.id) || waitingFor(combat).length) return;
  advancing = true;
  try { await (nextTurn ?? (() => combat.nextTurn()))(); } finally { advancing = false; }
}

/** renderTokenHUD: a chequered flag on the left column for an owned member of the shared turn that has not ended yet. */
export function onRenderTokenHUD(app, html) {
  const root = html?.querySelector ? html : html?.[0];
  const doc = app.object?.document ?? app.document, col = root?.querySelector(".col.left");
  const combat = game.combat, c = combatantFor(combat, doc?.id, doc?.parent?.id);
  if (!doc?.isOwner || !col || !c || !waitsForAll() || !activeIds(combat).has(c.id) || c.getFlag(MODULE_ID, "done")) return;
  col.insertAdjacentHTML("beforeend", `<button type="button" class="control-icon bg3-end-turn" data-tooltip="${L("Turns.EndButton")}"><i class="fa-solid fa-flag-checkered"></i></button>`);
  col.querySelector(".bg3-end-turn")?.addEventListener("click", safe(() => endTurn(combat)));
}

/** BG3's End turn button, on every player's screen while a character of theirs is on turn: a press ends their own part, and it then names
 *  who is still to act. The GM has the tracker. */
export function refreshEndButton() {
  const old = document.getElementById("bg3-end-turn"), combat = game.combat;
  const onTurn = !game.user.isGM && combat?.started && waitsForAll() && [...activeIds(combat)].some((id) => combat.combatants.find((c) => c.id === id)?.isOwner);
  const waiting = onTurn ? waitingFor(combat) : [], mine = waiting.some((c) => c.isOwner);
  const text = mine ? L("Turns.EndButton") : L("Turns.WaitingShort", { names: waiting.map(nameOf).join(", ") });
  if (old && waiting.length && old.textContent === text && old.disabled === !mine) return; // the same button stays: one swapped between press and release loses the click
  old?.remove();
  if (!waiting.length) return; // not this player's turn, or all done and the pointer about to move
  const b = document.createElement("button");
  b.id = "bg3-end-turn"; b.type = "button"; b.disabled = !mine;
  b.textContent = text;
  // ponytail: a fixed spot above the hotbar; a client setting if it covers another module's bar
  b.style.cssText = `position:fixed;left:50%;bottom:120px;transform:translateX(-50%);z-index:60;width:auto;height:auto;padding:10px 24px;font-size:18px;font-weight:bold;color:#f5e6c8;background:#2b1d12;border:2px solid #b8924a;border-radius:8px;pointer-events:auto;${mine ? "cursor:pointer" : "opacity:.7"}`;
  b.addEventListener("click", safe(async () => { b.disabled = true; try { await endTurn(game.combat); } finally { refreshEndButton(); } }));
  document.body.append(b);
}

/** combatTurn (initiating client): move the pointer past the whole group, or back to a group's first member. A player's End turn while
 *  another connected player of the group has not ended only ends their own part: the pointer, the round and the world time hold. */
export function onCombatTurn(combat, updateData, updateOptions) {
  if ((updateOptions?.direction ?? 1) > 0 && !game.user.isGM && waitsForAll() && waitingFor(combat).some((c) => !c.isOwner)) {
    endTurn(combat); // flags and the notice; nothing to await inside a sync hook
    updateData.turn = combat.turn;
    updateData.round = combat.round;
    if (updateOptions?.worldTime) updateOptions.worldTime.delta = 0;
    return;
  }
  const jump = jumpTurn({ turns: turnsOf(combat), groups: groupsOf(combat), turn: combat.turn, direction: updateOptions?.direction ?? 1, skipDefeated: skipDefeated(combat) });
  if (!jump) return;
  updateData.turn = jump.turn;
  if (jump.roundDelta) {
    // Foundry would have gone through nextRound(): mirror what it does so round listeners and world time stay right.
    updateData.round = combat.round + jump.roundDelta;
    if (updateOptions?.worldTime) updateOptions.worldTime.delta = CONFIG.time?.roundTime ?? updateOptions.worldTime.delta;
    Hooks.callAll("combatRound", combat, updateData, updateOptions);
  }
}

/** Foundry 14 and dnd5e 6 judge turn expiries against the tracker's current combatant only: dnd5e's pseudo expiries (duration.expiry
 *  targetStart/targetEnd, "until the start of your next turn") need combat.combatant to be the effect's actor, and core's numeric ones
 *  (expiry turnStart/turnEnd with a value in rounds or time) fire at that combatant's turn edge. A shared turn's other members never
 *  become it, so their effects (Gambit's Command, Midi's reaction marker, round-long buffs) are expired here at the group's start and end,
 *  through DAE's expireEffect (its delete/suppress setting) when DAE is there. An effect applied during this very turn lasts to the next
 *  one, as dnd5e has it. ponytail: the source-side expiries (sourceStart/sourceEnd) are left to core; "turns" units count as rounds. */
export async function expireShared(members, { kind, round, turn, skipId }) {
  const pseudo = kind === "turnStart" ? "targetStart" : "targetEnd";
  const expire = (e) => globalThis.DAE?.expireEffect ? DAE.expireEffect(e, { "expiry-reason": `bg3-flow:${kind}` })
    : CONFIG.ActiveEffect?.expiryAction === "update" ? e.update?.({ "duration.expired": true }) : e.delete?.();
  for (const c of members) {
    if (c.id === skipId) continue;
    for (const e of [...(c.actor?.appliedEffects ?? c.actor?.effects ?? [])]) {
      const d = e.duration ?? {}, sr = e.start?.round ?? d.startRound, st = e.start?.turn ?? d.startTurn;
      let due = false;
      if (d.expiry === pseudo || (e.flags?.dae?.specialDuration ?? []).includes(kind)) due = !(sr === round && st === turn);
      else if (d.expiry === kind && Number.isFinite(d.value)) due = ["rounds", "turns"].includes(d.units) ? round - (sr ?? round) >= d.value : (d.remaining ?? Infinity) <= 0;
      if (due) await expire(e);
    }
  }
}

// Gambit's opportunity attack fires only for the mover that is combat.current (the tracker's pointer): a shared-turn member walking on
// its group's turn would never draw one. For its own move, on the moving client, the member is written into combat.current; Foundry
// recomputes `current` at the next combat update, and preUpdateCombat puts it back before the turn change reads it.
let shimmed = null;
function shimCurrent(combat, combatant, doc) {
  if (!combat.current) return;
  shimmed ??= { combat, current: { ...combat.current } };
  combat.current.combatantId = combatant.id;
  combat.current.tokenId = combatant.tokenId ?? doc.id;
}
/** preUpdateCombat / preDeleteCombat (initiating client): the real pointer back before Foundry compares it. */
export function onPreUpdateCombat(combat) {
  if (!shimmed || shimmed.combat !== combat) return;
  Object.assign(combat.current, shimmed.current);
  shimmed = null;
}

/** deleteActiveEffect on the player's client: taking Prone off on one's own turn is standing up, which costs half the speed. The GM's
 *  client (a spell, an expiry, the DM's word) stands nobody up at a price. */
export async function onStandUp(effect, _options, userId) {
  const actor = effect?.parent;
  if (game.user.isGM || userId !== game.user.id || !effect?.statuses?.has?.("prone") || actor?.statuses?.has?.("prone") || !game.combat?.started) return;
  const ids = activeIds(game.combat), c = game.combat.combatants.find((c) => c.actor === actor && ids.has(c.id));
  if (c) await c.setFlag(MODULE_ID, "stood", turnStamp());
}

/** A monster on the autopilot gets up at the start of its turn, for half its speed. Not with no speed or incapacitated, nor when what
 *  keeps it down does more than that (an effect with other statuses is a spell's or a feature's to end). Returns whether it did. */
export async function standUp(combatant) {
  const actor = combatant?.actor;
  if (!actor?.statuses?.has?.("prone") || isHelpless(actor) || !(actor.system?.attributes?.movement?.speeds?.walk > 0)) return false;
  const down = [...(actor.effects ?? [])].filter((e) => !e.disabled && e.statuses?.has?.("prone"));
  if (!down.length || down.some((e) => e.statuses.size > 1)) return false;
  await actor.deleteEmbeddedDocuments("ActiveEffect", down.map((e) => e.id));
  if (actor.statuses.has("prone")) return false;
  await combatant.setFlag(MODULE_ID, "stood", turnStamp());
  return true;
}

/** combatTurnChange (GM only acts): at a group's first member, or a lone creature's turn, reset members' movement and Dash, run DAE's turn expiries for the members
 *  DAE does not see, announce the shared turn. */
export async function onCombatTurnChange(combat, prior, current) {
  if (!game.users.activeGM?.isSelf || !combat?.started) return; // one GM acts, however many are connected
  const turns = turnsOf(combat), groups = groupsOf(combat);
  const shared = !!groupOf(groups, turns[current.turn]?.id);
  if (shared && !isGroupStart(groups, turns, current.turn, skipDefeated(combat))) return;
  // A creature alone between two of the other side is its own turn: the same reset, no chat line.
  const membersOf = (turn) => (turns[turn] ? groupOf(groups, turns[turn].id)?.ids ?? [turns[turn].id] : []).map((id) => combat.combatants.find((c) => c.id === id)).filter(Boolean);
  const members = membersOf(current.turn);
  if (typeof prior?.turn === "number" && prior.turn !== current.turn) await expireShared(membersOf(prior.turn), { kind: "turnEnd", round: prior.round ?? combat.round, turn: prior.turn, skipId: prior.combatantId ?? turns[prior.turn]?.id });
  await expireShared(members, { kind: "turnStart", round: combat.round, turn: current.turn, skipId: current.combatantId ?? combat.combatant?.id });
  for (const c of members) {
    await c.token?.clearMovementHistory?.();
    if (isDash(c)) await c.unsetFlag(MODULE_ID, "dash");
    if (c.getFlag(MODULE_ID, "done")) await c.unsetFlag(MODULE_ID, "done");
  }
  const shown = members.filter((c) => !c.token?.hidden); // a GM-hidden token gives nothing away in the public line
  if (shared && shown.length) await ChatMessage.create({ content: L("Turns.Shared", { names: shown.map((c) => c.token?.name ?? c.name).join(", ") }) });
}

/** preMoveToken (initiating client): veto off-turn moves and moves beyond the speed budget. */
export function onPreMoveToken(doc, movement) {
  const combat = game.combat;
  const combatant = combatantFor(combat, doc.id, doc.parent?.id);
  if (!combatant) return;
  const waypoints = [...(movement.passed?.waypoints ?? []), ...(movement.pending?.waypoints ?? [])];
  const action = waypoints.at(-1)?.action ?? doc.movementAction ?? "walk"; // the last waypoint carries this move's action
  if (CONFIG.Token.movement.actions[action]?.teleport) return;
  if (activeIds(combat).has(combatant.id) && combat.combatant?.id !== combatant.id) shimCurrent(combat, combatant, doc); // Gambit's opportunity attack sees this member as the mover on turn
  if (game.user.isGM && !game.settings.get(MODULE_ID, "lockGmMovement")) return;
  if (!game.user.isGM) { // a dominated character is the DM's; a confused one walks only on a 9-10 (a 1 is walked by the GM's client)
    const name = combatant.token?.name ?? doc.name, roll = confusionRoll(combatant);
    if (isDominated(doc.actor)) { warn(L("Turns.Dominated", { name })); return false; }
    if (roll && roll <= 8) { warn(L("Turns.Confused", { name, roll })); return false; }
  }
  if (!activeIds(combat).has(combatant.id)) { warn(L("Turns.NotYourTurn")); return false; }
  const limit = limitFor(doc, combatant, action);
  const spent = movement.history?.cost ?? 0;
  const cost = (movement.passed?.cost ?? 0) + (movement.pending?.cost ?? 0);
  const { ok } = canMove({ spent, cost, limit });
  if (ok) return;
  // Past the speed with the action (or Cunning Action's bonus action) still there: a Dash, paid and flagged, as BG3 lets you keep walking.
  if (game.settings.get(MODULE_ID, "autoDash") !== false && !isDash(combatant)) {
    const pay = dashCost(doc.actor);
    if (pay && canMove({ spent, cost, limit: limit * 2 }).ok) {
      payAction(doc.actor, pay).catch((err) => console.error(`[${MODULE_ID}]`, err));
      combatant.setFlag(MODULE_ID, "dash", true).catch((err) => console.error(`[${MODULE_ID}]`, err));
      ChatMessage.create({ speaker: ChatMessage.getSpeaker?.({ token: doc }) ?? {}, content: L("Turns.AutoDash", { name: combatant.token?.name ?? doc.name ?? doc.id, cost: L(pay === "bonus" ? "Economy.Bonus" : "Economy.Action") }) }).catch(() => {});
      return;
    }
  }
  warn(L("Turns.NoMovement", { spent: Math.round(spent), limit })); return false;
}

/**
 * midi-qol.preTargetingV2: Midi marks any attack by someone other than Foundry's current combatant as an
 * opportunity attack and spends their reaction. A shared-turn member is on turn, so skip that check for them.
 */
export async function onPreTargetingTurns({ workflow, usage }) {
  const combat = game.combat;
  if (!combat?.started) return;
  const combatant = combat.combatants.find((c) => c.actor === workflow?.actor);
  if (!game.user.isGM) { // a dominated character is the DM's; a confused one acts only on a 7-10 (7-8: only the melee attack the table was told of)
    const name = combatant?.token?.name ?? workflow?.actor?.name, roll = confusionRoll(combatant), a = workflow?.activity;
    const melee = a?.type === "attack" && a?.attack?.type?.value === "melee";
    if (isDominated(workflow?.actor)) { ui.notifications.warn(L("Turns.Dominated", { name })); return false; }
    if (roll && (roll <= 6 || (roll <= 8 && !melee))) { ui.notifications.warn(L("Turns.Confused", { name, roll })); return false; }
  }
  if (!usage?.midiOptions || !combatant || !activeIds(combat).has(combatant.id)) return;
  usage.midiOptions.proceedChecks = { ...usage.midiOptions.proceedChecks, checkAoO: false };
}

/** dnd5e.postUseActivity: using an item named like Dash flags the combatant until its group's next turn. */
export async function onPostUseActivity(activity) {
  const names = String(game.settings.get(MODULE_ID, "dashNames") ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!names.includes(String(activity?.item?.name ?? "").trim().toLowerCase())) return;
  // Same object, not same id: unlinked tokens' synthetic actors all share the base actor's id.
  const combatant = game.combat?.started ? game.combat.combatants.find((c) => c.actor === activity.actor) : null;
  if (combatant) await combatant.setFlag(MODULE_ID, "dash", true);
}

/** Macro / GM helper: `game.modules.get("bg3-flow").api.toggleDash(combatant)`. */
export async function toggleDash(combatant) {
  if (isDash(combatant)) await combatant.unsetFlag(MODULE_ID, "dash");
  else await combatant.setFlag(MODULE_ID, "dash", true);
  drawReach();
}

let reach = null;
/** The remaining movement, in the shape the scene's grid measures (a square where diagonals cost 5 ft: a circle promised less than the ruler gave), around every token that may act now and that this user can see (the GM sees them all). */
export function drawReach() {
  if (!canvas?.ready) return;
  if (reach && !reach.destroyed) reach.destroy();
  reach = null;
  const combat = game.combat;
  if (!combat?.started) return;
  const active = activeIds(combat);
  const g = new PIXI.Graphics();
  for (const token of canvas.tokens.placeables ?? canvas.tokens.controlled) {
    const combatant = combatantFor(combat, token.id, canvas.scene.id);
    if (!combatant || !active.has(combatant.id)) continue;
    if (!game.user.isGM && !token.visible) continue; // hidden or out of sight: no hint of where it is
    const doc = token.document;
    const limit = limitFor(doc, combatant, doc.movementAction ?? "walk");
    const spent = (doc.movementHistory ?? []).reduce((s, w) => s + (w.cost ?? 0), 0);
    const remaining = limit - spent;
    if (remaining <= 0) continue;
    const px = remaining / canvas.dimensions.distance * canvas.dimensions.size;
    const { x, y } = token.center; // live sprite position: refreshToken redraws while it animates
    const shape = canvas.grid?.isGridless ? null : canvas.grid?.getCircle?.({ x, y }, remaining);
    if (shape?.length && typeof g.circle === "function") g.poly(shape).fill({ color: 0x44aaff, alpha: 0.08 }).stroke({ width: 2, color: 0x44aaff, alpha: 0.8 });
    else if (shape?.length) g.lineStyle(2, 0x44aaff, 0.8).beginFill(0x44aaff, 0.08).drawPolygon(shape.flatMap((p) => [p.x, p.y])).endFill();
    else if (typeof g.circle === "function") g.circle(x, y, px).fill({ color: 0x44aaff, alpha: 0.08 }).stroke({ width: 2, color: 0x44aaff, alpha: 0.8 }); // PIXI 8
    else g.lineStyle(2, 0x44aaff, 0.8).beginFill(0x44aaff, 0.08).drawCircle(x, y, px).endFill(); // PIXI 7
  }
  canvas.interface.addChild(g);
  reach = g;
}

/**
 * Foundry's turn marker (v13+) shows on the current combatant only; a shared turn shows it on every member. Wrapper body for
 * Token#_refreshTurnMarker (MIXED): a member that is not Foundry's current combatant gets the same marker core would give it
 * (child at index 0, registered in canvas.tokens.turnMarkers so the layer animates it, drawn); anything else is core's call.
 */
export function refreshTurnMarker(token, wrapped) {
  const combat = game.combat;
  const c = combatantFor(combat, token.id, token.document?.parent?.id ?? canvas?.scene?.id);
  const member = !!c && combat.combatant?.id !== c.id && activeIds(combat).has(c.id);
  const enabled = !!CONFIG.Combat?.settings?.turnMarker?.enabled && token.document?.turnMarker?.mode !== CONST.TOKEN_TURN_MARKER_MODES?.DISABLED;
  const Marker = foundry.canvas?.placeables?.tokens?.TokenTurnMarker;
  if (!member || !enabled || !Marker) return wrapped();
  if (!token.turnMarker) token.turnMarker = token.addChildAt(new Marker(token), 0);
  canvas.tokens.turnMarkers.add(token);
  token.turnMarker.draw();
}

/** Initiative count 20, losing ties: the lair acts before the first group (or turn, without shared turns) that starts below 20, and at
 *  the top of the round when nobody is below 20. Returns the turn index the lair precedes. */
export function lairTurn(combat, grouped = true) {
  const turns = combat.turns ?? [];
  const i0 = turns.findIndex((c) => !((c.initiative ?? 0) >= 20));
  if (i0 < 0) return 0;
  if (!grouped) return i0;
  const groups = groupsOf(combat), ts = turnsOf(combat);
  for (let i = i0; i < turns.length; i++) if (!groupOf(groups, ts[i].id) || isGroupStart(groups, ts, i, skipDefeated(combat))) return i; // a lone combatant is its own start
  return 0;
}

/** Core only flags the current combatant's token and the tokens already marked: ask every token to look again when the group changes. */
export function refreshTurnMarkers() {
  if (!canvas?.ready) return;
  for (const t of canvas.tokens?.placeables ?? []) t.renderFlags?.set?.({ refreshTurnMarker: true });
}

/** Combat#_onEndTurn (lead GM): when the pointer jumps a group, Foundry ends its other members' turns marked `skipped`, and CAT runs nothing for
 *  those (CPR's Wall of Fire burned only one of two goblins). They did have their turn, so the mark comes off. CAT reads it from this same object
 *  after the wrapped call, so the order of the wrappers does not matter. ponytail: turn starts keep theirs, Foundry sends them only as the group ends. */
export function endSharedTurn(combat, combatant, context) {
  if (!context?.skipped || combatant.isDefeated) return;
  if (groupOf(groupsOf(combat), combatant.id)?.ids.includes(combat.previous?.combatantId)) context.skipped = false;
}

export function registerTurns() {
  if (typeof libWrapper !== "undefined") {
    const endTurnSafe = safeSync(endSharedTurn);
    libWrapper.register(MODULE_ID, "CONFIG.Combat.documentClass.prototype._onEndTurn", function (wrapped, combatant, context, ...args) { endTurnSafe(this, combatant, context); return wrapped(combatant, context, ...args); }, "WRAPPER");
    libWrapper.register(MODULE_ID, "foundry.canvas.placeables.Token.prototype._refreshTurnMarker", function (wrapped, ...args) { return refreshTurnMarker(this, () => wrapped(...args)); }, "MIXED");
  }
  for (const h of ["combatTurnChange", "combatStart", "deleteCombat", "updateCombatant", "canvasReady", "createActiveEffect", "deleteActiveEffect"]) Hooks.on(h, safe(refreshTurnMarkers)); // the effects: a dead status (Midi's at 0 hp) defeats without touching the combatant
  for (const h of ["updateCombat", "combatTurnChange", "deleteCombat", "createCombatant", "updateCombatant", "deleteCombatant", "userConnected", "canvasReady", "createActiveEffect", "deleteActiveEffect"]) Hooks.on(h, safeSync(refreshEndButton));
  Hooks.on("combatTurn", safeSync(onCombatTurn));
  Hooks.on("combatTurnChange", safe(onCombatTurnChange));
  for (const h of ["preUpdateCombat", "preDeleteCombat"]) Hooks.on(h, safeSync(onPreUpdateCombat));
  Hooks.on("updateCombatant", safe(onUpdateCombatant));
  Hooks.on("deleteActiveEffect", safe(onStandUp));
  Hooks.on("renderTokenHUD", safeSync(onRenderTokenHUD));
  Hooks.on("preMoveToken", safeSync(onPreMoveToken)); // sync: a Promise would never veto
  Hooks.on("dnd5e.postUseActivity", safe(onPostUseActivity));
  Hooks.on("midi-qol.preTargetingV2", safe(onPreTargetingTurns));
  // moveToken fires before the sprite moves; follow the animation instead.
  Hooks.on("refreshToken", safeSync((token, flags) => {
    if (!flags?.refreshPosition) return;
    const c = combatantFor(game.combat, token.id, canvas?.scene?.id);
    if (c && activeIds(game.combat).has(c.id)) drawReach();
  }));
  for (const h of ["combatTurnChange", "combatStart", "deleteCombat", "updateCombatant", "canvasReady", "sightRefresh", "createActiveEffect", "deleteActiveEffect"]) {
    Hooks.on(h, safe(drawReach));
  }
  log("turns on");
}
