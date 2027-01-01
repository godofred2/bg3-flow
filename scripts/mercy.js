// Way of Mercy Monk (2014, Tasha's), which nothing in the stack automates. `api.addMercy(actor)` (GM) gives the sheet what its import left out,
// never touching what it has: Hand of Healing and Hand of Harm as features that spend the sheet's own ki, and a healing activity for Hand of
// Ultimate Mercy. Here at play: Hand of Harm once per turn, and Physician's Touch (level 6) offering the condition to end after a healing.
// ponytail: the "Flurry of Blows" activities are free and trust the player to have used Flurry of Blows this turn.
import { MODULE_ID, log, safe } from "./main.js";
import { turnStamp } from "./economy.js";
import { endConditionsAsGm } from "./prompts.js";

const L = (key, data) => data ? game.i18n.format(`BG3FLOW.${key}`, data) : game.i18n.localize(`BG3FLOW.${key}`);
const CURABLE = ["blinded", "deafened", "paralyzed", "poisoned", "stunned"];
const idOf = (item) => item?.identifier ?? item?.system?.identifier ?? "";
const find = (actor, id) => [...(actor?.items ?? [])].find((i) => i.type === "feat" && idOf(i) === id) ?? null;
const monkLevel = (actor) => actor?.classes?.monk?.system?.levels ?? 0;

/** The martial arts die: the class's own scale value, whatever the import calls it, so it grows with the level; else the die of this level. */
export function martialDie(actor) {
  const key = Object.entries(actor?.system?.scale?.monk ?? {}).find(([, v]) => v?.faces)?.[0];
  if (key) return `@scale.monk.${key}`;
  const lv = monkLevel(actor);
  return `1d${lv >= 17 ? 10 : lv >= 11 ? 8 : lv >= 5 ? 6 : 4}`;
}

const part = (formula, type) => ({ custom: { enabled: true, formula }, types: [type] });
const ki = (kiId, n) => [{ type: "itemUses", target: kiId, value: String(n), scaling: { mode: "", formula: "" } }];
const touch = { range: { units: "touch", override: true }, target: { affects: { type: "creature", count: "1" }, template: { type: "" }, prompt: false, override: true }, duration: { units: "inst", override: true } };
const activity = (id, type, name, activation, targets, rest) => ({ _id: id, type, name, activation: { type: activation, override: true }, consumption: { spellSlot: false, targets }, ...touch, ...rest });

/** The two features as item data. Hand of Healing replaces a flurry strike for no ki from level 3, Hand of Harm from level 11 (Flurry of Healing and Harm). */
export function mercyItems(actor, kiId) {
  const die = martialDie(actor), lv = monkLevel(actor), heal = { healing: part(`${die} + @abilities.wis.mod`, "healing") };
  const harm = { damage: { parts: [part(`${die} + @abilities.wis.mod`, "necrotic")] }, effects: lv >= 6 ? [{ _id: "bg3MercyPoison00" }] : [] };
  const base = (identifier, name, hint, activities, effects = []) => ({ name, type: "feat", img: identifier === "hand-of-healing" ? "icons/magic/life/heart-cross-green.webp" : "icons/magic/unholy/hand-claw-fog-green.webp",
    system: { identifier, source: { rules: "2014", book: "TCE" }, type: { value: "class" }, description: { value: `<p>${hint}</p>` }, activities: Object.fromEntries(activities.map((a) => [a._id, a])) }, effects });
  return [
    base("hand-of-healing", "Hand of Healing", L("Mercy.HealHint"), [
      activity("bg3MercyHeal0000", "heal", "Hand of Healing", "action", ki(kiId, 1), heal),
      activity("bg3MercyHeal0001", "heal", L("Mercy.Flurry", { name: "Hand of Healing" }), "special", [], heal)]),
    base("hand-of-harm", "Hand of Harm", L("Mercy.HarmHint"), [
      activity("bg3MercyHarm0000", "damage", "Hand of Harm", "special", ki(kiId, 1), harm),
      ...(lv >= 11 ? [activity("bg3MercyHarm0001", "damage", L("Mercy.Flurry", { name: "Hand of Harm" }), "special", [], harm)] : [])],
      // ponytail: to the end of the target's next turn, not of the monk's: a shared turn would never see the latter, and poison only weighs on the target's own rolls
      lv >= 6 ? [{ _id: "bg3MercyPoison00", name: "Hand of Harm", img: "icons/svg/poison.svg", statuses: ["poisoned"], transfer: false, duration: { expiry: "targetEnd" } }] : [])
  ];
}

/** Add what is missing. Returns the names touched; run again, it does nothing. */
export async function addMercy(actor) {
  if (!game.user.isGM) return [];
  const kiItem = find(actor, "ki") ?? [...(actor?.items ?? [])].find((i) => i.type === "feat" && /^ki$/i.test(i.name));
  if (!kiItem || monkLevel(actor) < 3) { ui.notifications.warn(L("Mercy.NoKi", { name: actor?.name ?? "?" })); return []; }
  const done = [], fresh = mercyItems(actor, kiItem.id).filter((d) => !find(actor, d.system.identifier));
  if (fresh.length) { await actor.createEmbeddedDocuments("Item", fresh, { keepEmbeddedIds: true }); done.push(...fresh.map((d) => d.name)); }
  const ultimate = find(actor, "hand-of-ultimate-mercy");
  if (ultimate && ![...ultimate.system.activities].some((a) => a.type === "heal")) {
    const old = [...ultimate.system.activities].map((a) => a.id);
    await ultimate.createActivity("heal", { name: ultimate.name, activation: { type: "action", override: true }, ...touch, healing: part("4d10 + @abilities.wis.mod", "healing"),
      consumption: { spellSlot: false, targets: [{ type: "itemUses", target: "", value: "1" }, ...ki(kiItem.id, 5)] } }, { renderSheet: false });
    for (const id of old) await ultimate.deleteActivity(id);
    done.push(ultimate.name);
  }
  log(`mercy: ${actor.name}: ${done.join(", ") || "nothing missing"}`);
  return done;
}

const lastHarm = new Map();
/** midi-qol.preTargetingV2: a second Hand of Harm in the same turn is refused, with nothing spent. */
export function onPreTargetingMercy({ workflow } = {}) {
  const stamp = turnStamp();
  if (idOf(workflow?.item) !== "hand-of-harm" || !stamp || lastHarm.get(workflow.actor?.uuid) !== stamp) return;
  ui.notifications.warn(L("Mercy.Once"));
  return false;
}

/** Ask which condition the touch ends; null for none. */
async function askCondition(name, options) {
  const r = await foundry.applications.api.DialogV2.wait({ window: { title: "Physician's Touch" }, content: `<p>${foundry.utils.escapeHTML(L("Mercy.Ask", { name }))}</p>`, rejectClose: false,
    buttons: [...options.map((s) => ({ action: s, label: game.i18n.localize(CONFIG.DND5E?.conditionTypes?.[s]?.name ?? s) })), { action: "none", label: L("Mercy.None"), default: true }] });
  return options.includes(r) ? r : null;
}

/** midi-qol.RollComplete on the monk's client. */
export async function onRollCompleteMercy(workflow, { ask = askCondition, end = endConditionsAsGm } = {}) {
  if (!workflow || workflow.aborted) return;
  const id = idOf(workflow.item), actor = workflow.actor;
  if (id === "hand-of-harm") lastHarm.set(actor?.uuid, turnStamp());
  const ultimate = id === "hand-of-ultimate-mercy";
  if (!ultimate && !(id === "hand-of-healing" && monkLevel(actor) >= 6)) return;
  for (const t of workflow.targets ?? []) {
    const target = (t.document ?? t).actor, has = CURABLE.filter((s) => target?.statuses?.has?.(s));
    if (ultimate) { await end(target.uuid, [...has, "dead"]); continue; } // back from the dead without any of them
    const pick = has.length ? await ask(t.name ?? target.name, has) : null;
    if (pick) await end(target.uuid, [pick]);
  }
}

export function registerMercy() {
  Hooks.on("midi-qol.preTargetingV2", safe(onPreTargetingMercy));
  Hooks.on("midi-qol.RollComplete", safe((w) => onRollCompleteMercy(w)));
  log("mercy monk on");
}
