// Three features the installed stack leaves to the table (2014 rules). Shadow Martyr (Echo Knight 10; CPR has it only after 2.1.7): before an
// attack on an ally the knight sees, the echo steps in and takes it. Shield Master: the shield's bonus on a Dexterity save against what
// targets only you, no damage on a passed one for the reaction, and the bonus action shove. Grudge-Bearer: advantage against the chosen kind
// in round 1, and its opportunity attacks against you at disadvantage. `api.addFeats(actor, { foe })` (GM) gives the sheet the shove and the foe.
import { MODULE_ID, log, safe } from "./main.js";
import { sees } from "./encounters.js";
import { dragSquare } from "./grapple.js";
import { actingCombatant } from "./economy.js";
import { activeOwner, confirmFor, spendAsGm, moveAsGm, shieldSaveAsGm, proneAsGm } from "./prompts.js";

const L = (key, data) => data ? game.i18n.format(`BG3FLOW.${key}`, data) : game.i18n.localize(`BG3FLOW.${key}`);
const idOf = (item) => item?.identifier ?? item?.system?.identifier ?? "";
export const featOf = (actor, id) => [...(actor?.items ?? [])].find((i) => i.type === "feat" && idOf(i) === id) ?? null;
const docOf = (t) => t?.document ?? t;
const SHOVE = "bg3ShieldShove00";
const canReact = (actor) => !globalThis.MidiQOL?.hasUsedReaction?.(actor) && !["incapacitated", "unconscious", "paralyzed", "stunned", "petrified"].some((s) => actor?.statuses?.has?.(s));
const usesLeft = (item) => { const u = item.system?.uses, max = parseInt(u?.max); return !(max > 0) || (u.spent ?? 0) < max; };
const kindOf = (actor) => String(actor?.system?.details?.type?.value ?? "").toLowerCase();
const ask = (actor, title, text) => confirmFor(activeOwner(actor)?.id ?? null, title, text);

/** The echoes of this knight on a scene: CAT marks each summoned actor with its owner and the item or activity that made it. */
export function echoesOf(actor, scene) {
  const manifest = featOf(actor, "manifest-echo");
  if (!manifest) return [];
  return [...(scene?.tokens ?? [])].filter((d) => { const s = d.actor?.flags?.cat?.summon; return s?.owner === actor.uuid && String(s.sourceDocument ?? "").startsWith(manifest.uuid) && (d.actor.system?.attributes?.hp?.value ?? 1) > 0; });
}
const touches = (a, b, s) => a.x <= b.x + (b.width ?? 1) * s && b.x <= a.x + (a.width ?? 1) * s && a.y <= b.y + (b.height ?? 1) * s && b.y <= a.y + (a.height ?? 1) * s;

/** midi-qol.preAttackRoll (awaited, before advantage is worked out): the echo may take an attack aimed at an ally.
 *  ponytail: asked only for the knight's own side; the square is the free one nearest to the echo, walls not looked at (the DM can drag it). */
export async function onPreAttackMartyr(workflow, deps = {}) {
  const { confirm = ask, see = sees } = deps;
  if (workflow?.activity?.type !== "attack" || workflow.targets?.size !== 1) return;
  const attacker = docOf(workflow.token), target = docOf([...workflow.targets][0]), scene = target?.parent;
  if (!attacker || !scene) return;
  for (const knight of [...(scene.tokens ?? [])]) {
    const actor = knight.actor, item = featOf(actor, "shadow-martyr");
    if (!item || knight === target || actor === workflow.actor || knight.disposition !== target.disposition || attacker.disposition === target.disposition) continue;
    if (!usesLeft(item) || !canReact(actor)) continue;
    const echoes = echoesOf(actor, scene);
    if (!echoes.length || echoes.includes(target) || !see(knight, target)) continue;
    const size = scene.grid?.size ?? canvas.grid.size, near = echoes.find((e) => touches(e, target, size)), echo = near ?? echoes[0], to = near ? null : dragSquare(target, echo);
    if (!near && !to) continue; // nowhere to stand next to the target
    if (!await confirm(actor, item.name, L("Feats.Martyr", { attacker: attacker.name, target: target.name }))) continue;
    await spendAsGm(actor.uuid, item.uuid);
    if (to) await moveAsGm(echo.uuid, to, "displace");
    workflow.targets = new Set([echo.object ?? echo]);
    if (game.user.targets?.has?.(target.object)) canvas.tokens?.setTargets?.([echo.id]);
    await ChatMessage.create({ content: L("Feats.MartyrDone", { name: knight.name, attacker: attacker.name, target: target.name }) });
    log(`shadow martyr: ${echo.name} takes ${attacker.name}'s attack on ${target.name}`);
    return;
  }
}

const foeOf = (actor) => { const i = featOf(actor, "grudge-bearer"); return i ? i.flags?.[MODULE_ID]?.foe ?? null : null; };
/** An opportunity attack: Gambit's own mark, else a melee attack with the reaction by someone not on turn (a legendary action is not one). */
function isOpportunity(workflow) {
  if (workflow.workflowOptions?.["gambits-premades"]?.opportunityAttack) return true;
  return !!game.combat?.started && workflow.activity?.activation?.type !== "legendary" && ["mwak", "msak"].includes(workflow.activity?.actionType) && !actingCombatant(workflow.actor);
}
/** midi-qol.preAttackRollConfig (advantage already worked out): Grudge-Bearer on either side of the attack. */
export function onAttackConfigGrudge(workflow) {
  const target = docOf([...(workflow?.targets ?? [])][0])?.actor, tracker = workflow?.attackRollModifierTracker;
  if (!target || !tracker) return;
  const mine = foeOf(workflow.actor), theirs = foeOf(target);
  if (mine && game.combat?.started && game.combat.round === 1 && kindOf(target) === mine) tracker.advantage.add("bg3Grudge", "Grudge-Bearer");
  if (theirs && kindOf(workflow.actor) === theirs && isOpportunity(workflow)) tracker.disadvantage.add("bg3Grudge", "Grudge-Bearer");
}

/** What the equipped shield adds to AC, its magic included; 0 without one. */
export function shieldBonus(actor) {
  const a = [...(actor?.items ?? [])].find((i) => i.type === "equipment" && i.system?.type?.value === "shield" && i.system.equipped)?.system.armor;
  return a ? (a.value ?? 0) + (Number(a.magicalBonus) || 0) : 0;
}
const isDex = (workflow) => { const a = (workflow?.saveActivity ?? workflow?.activity)?.save?.ability; return !!(a?.has?.("dex") ?? a === "dex"); };
const shielded = new WeakMap(); // workflow -> the actor that got the bonus
/** midi-qol.preTargetSave (awaited): the shield's bonus as a passing effect, so the roll gets it on whatever client it is made. */
export async function onPreTargetSaveShield(token, workflow) {
  const actor = docOf(token)?.actor, bonus = shieldBonus(actor);
  if (!bonus || !isDex(workflow) || workflow.targets?.size !== 1 || workflow.activity?.target?.template?.type || !featOf(actor, "shield-master") || actor.statuses?.has?.("incapacitated")) return;
  await shieldSaveAsGm(actor.uuid, bonus);
  shielded.set(workflow, actor.uuid);
}
/** midi-qol.postCheckSaves (awaited, before the damage is applied): the bonus goes, and a passed save for half may become no damage. */
export async function onPostCheckSavesShield(workflow, { confirm = ask } = {}) {
  const had = shielded.get(workflow);
  if (had) { shielded.delete(workflow); await shieldSaveAsGm(had, 0); }
  if (!isDex(workflow) || (workflow.saveActivity ?? workflow.activity)?.damage?.onSave !== "half") return;
  for (const token of [...(workflow.saves ?? [])]) {
    const actor = docOf(token)?.actor, item = featOf(actor, "shield-master");
    if (!item || !shieldBonus(actor) || !canReact(actor) || [...(workflow.superSavers ?? [])].includes(token)) continue;
    if (!await confirm(actor, item.name, L("Feats.Shield", { item: workflow.item?.name ?? "" }))) continue;
    await spendAsGm(actor.uuid);
    workflow.semiSuperSavers = new Set([...(workflow.semiSuperSavers ?? []), token]); // Midi: no damage on a passed save
  }
}

const SIZES = ["tiny", "sm", "med", "lg", "huge", "grg"];
/** midi-qol.RollComplete on the shover's client: Athletics against the better of Athletics and Acrobatics, then prone or 5 ft away. */
export async function onRollCompleteShove(workflow, { choose = askShove } = {}) {
  if (!workflow || workflow.aborted || workflow.activity?.id !== SHOVE) return;
  const actor = workflow.actor, me = docOf(workflow.token), target = docOf([...(workflow.targets ?? [])][0]), other = target?.actor;
  if (!me || !other) return;
  if (!shieldBonus(actor)) return void ui.notifications.warn(L("Feats.NoShield", { name: me.name }));
  if (SIZES.indexOf(other.system.traits?.size) > SIZES.indexOf(actor.system.traits?.size) + 1) return void ui.notifications.warn(L("Feats.TooBig", { name: target.name }));
  const skill = (s) => other.system.skills?.[s]?.total ?? 0, best = skill("acr") > skill("ath") ? "acr" : "ath";
  const { result } = await MidiQOL.contestedRoll({ source: { rollType: "skill", ability: "ath", token: me, rollOptions: {} }, target: { rollType: "skill", ability: best, token: target, rollOptions: {} }, flavor: workflow.item?.name, displayResults: true, itemCardUuid: workflow.itemCardUuid, rollOptions: {} });
  if (!(result > 0)) return; // a tie leaves things as they were
  const pick = await choose(target.name);
  if (pick === "prone") await proneAsGm(other.uuid);
  else if (pick === "push") {
    const s = target.parent?.grid?.size ?? canvas.grid.size, mid = (d, k, w) => d[k] + ((d[w] ?? 1) * s) / 2;
    const dx = mid(target, "x", "width") - mid(me, "x", "width"), dy = mid(target, "y", "height") - mid(me, "y", "height"), far = Math.max(Math.abs(dx), Math.abs(dy)) / 2;
    const step = (v) => (Math.abs(v) >= far && v ? Math.sign(v) * s : 0); // away from the shover, diagonals included
    await moveAsGm(target.uuid, { x: target.x + step(dx), y: target.y + step(dy) }, CONFIG.Token.movement.actions.catForce ? "catForce" : "displace");
  }
}
async function askShove(name) {
  return foundry.applications.api.DialogV2.wait({ window: { title: "Shield Master" }, content: `<p>${foundry.utils.escapeHTML(L("Feats.Shove", { name }))}</p>`, rejectClose: false,
    buttons: [{ action: "prone", label: L("Feats.Prone"), default: true }, { action: "push", label: L("Feats.Push") }] });
}

/** Give a sheet what these need: Shield Master's shove, and Grudge-Bearer's foe (a creature type such as "undead"). Returns what it touched. */
export async function addFeats(actor, { foe } = {}) {
  if (!game.user.isGM) return [];
  const done = [], shield = featOf(actor, "shield-master"), grudge = featOf(actor, "grudge-bearer");
  if (shield && !shield.system.activities?.get?.(SHOVE)) {
    await shield.update({ [`system.activities.${SHOVE}`]: { _id: SHOVE, type: "utility", name: L("Feats.ShoveName"), activation: { type: "bonus", override: true }, range: { value: "5", units: "ft", override: true }, target: { affects: { type: "creature", count: "1" }, override: true }, consumption: { targets: [] } } });
    done.push(shield.name);
  }
  if (grudge && foe && foeOf(actor) !== String(foe).toLowerCase()) { await grudge.update({ [`flags.${MODULE_ID}.foe`]: String(foe).toLowerCase() }); done.push(grudge.name); }
  return done;
}

export function registerFeats() {
  Hooks.on("midi-qol.preAttackRoll", safe((w) => onPreAttackMartyr(w)));
  Hooks.on("midi-qol.preAttackRollConfig", safe(onAttackConfigGrudge));
  Hooks.on("midi-qol.preTargetSave", safe(onPreTargetSaveShield));
  Hooks.on("midi-qol.postCheckSaves", safe((w) => onPostCheckSavesShield(w)));
  Hooks.on("midi-qol.RollComplete", safe((w) => onRollCompleteShove(w)));
  log("feats on");
}
