// Table house rules, outside the autopilot. Pure decisions first, Foundry hooks last.
import { MODULE_ID, log, safeSync } from "./main.js";

const KEYS = new Set(["system.bonuses.mwak.damage", "system.rolls.damage.mwak.bonus", "system.bonuses.rwak.damage", "system.rolls.damage.rwak.bonus"]);
const WEAPON = { k: "roll.attack.classification", v: "weapon", o: "exact" }, STR = { k: "roll.ability", v: "str", o: "exact" };
// dnd5e 6 checks the conditions of an attribute change at data preparation, with no roll in sight: a per-roll condition needs a
// rule-type change (type "dnd5e.bonus", key "damage"), collected at every damage roll and filtered with that roll's data.
/** The table's "Strength twice" rule: Strength weapon attacks add the Strength modifier again (Enlarge, Giant's Might). */
export const STRENGTH_TWICE = Object.freeze({ key: "damage", type: "dnd5e.bonus", value: "@abilities.str.mod", conditions: JSON.stringify([WEAPON, STR]) });
const PAIR = [
  { key: "damage", type: "dnd5e.bonus", value: "@abilities.str.mod", conditions: JSON.stringify([WEAPON, STR]) },
  { key: "damage", type: "dnd5e.bonus", value: "1d4", conditions: JSON.stringify([WEAPON, { o: "NOT", v: STR }]) }
];
const bare = (conditions) => !conditions || ["{}", "[]"].includes(String(conditions).trim());
const isEnlargeBonus = (c) => KEYS.has(c.key) && (c.type ?? "add") === "add" && /^\+?\s*1d4\s*$/.test(String(c.value ?? "")) && bare(c.conditions);

/**
 * Enlarge (user house rule): an enlarged character adds its Strength modifier a second time instead of the 1d4 on Strength
 * weapon attacks; other weapon attacks keep the 1d4. Every 1d4 weapon damage bonus of the effect (melee or thrown, legacy or
 * new key) is replaced by one rule pair. Null when there is nothing to rewrite, or when it was rewritten already.
 */
export function enlargeChanges(name, changes) {
  if (!/enlarge|agrand/i.test(String(name ?? "")) || !changes.some(isEnlargeBonus)) return null;
  if (changes.some((c) => c.key === "damage" && c.type === "dnd5e.bonus")) return null;
  return [...changes.filter((c) => !isEnlargeBonus(c)), ...PAIR.map((c) => ({ ...c }))];
}

/** A spell of the prepared kind created on a character arrives prepared: CPR's automation (applied at import by Coven's Automation
 *  Toolkit) leaves imported spells unprepared, and a spell nobody can cast is not "working as it comes". Other preparation modes
 *  (always, pact, at will, innate), NPCs and spells already prepared are left alone. Returns whether it changed the item. */
export function prepareOnCreate(item) {
  if (game.settings.get(MODULE_ID, "preparedSpells") === false) return false;
  const sys = item.system ?? {}; // dnd5e 6: `method` (spell, pact, innate, atwill...) and `prepared` 0/1/2; the system says which methods prepare
  const prepares = CONFIG.DND5E?.spellcasting?.[sys.method]?.prepares ?? sys.method === "spell";
  if (item.type !== "spell" || item.parent?.type !== "character" || !prepares || sys.prepared) return false;
  item.updateSource({ "system.prepared": 1 });
  return true;
}

/** Midi set to consume resources by itself (the table's recipe, so a reaction spell skips the cast dialog) casts every spell at its base
 *  level. A leveled spell cast with a higher slot still available gets dnd5e's usage dialog back, where the slot is chosen. Cantrips,
 *  reactions, scrolls (fixed level), uses that asked for no dialog (the autopilot, a prompt) and actors without a higher slot do not. */
export function wantsSlotDialog(activity, usage) {
  if (game.settings.get(MODULE_ID, "askSpellLevel") === false || usage?.midiOptions?.configureDialog === false) return false;
  const item = activity?.item, level = item?.system?.level ?? 0;
  if (item?.type !== "spell" || !(level > 0) || !usage?.spell?.slot || usage.scaling === false || activity.activation?.type === "reaction") return false;
  return Object.values(activity.actor?.system?.spells ?? {}).some((s) => s?.value > 0 && s?.level > level);
}

const midiFlag = (key, value = "true") => ({ key: `flags.midi-qol.${key}`, type: "custom", value });
const NEAR = "getDistance(workflow.rangeDetails?.attackingToken ?? workflow.token, workflow.targets.first())";
const ATTACK_DIS = { key: "system.rolls.attack.mode", type: "add", value: "-1" }, GRANTS_ADV = midiFlag("grants.advantage.attack.all"), CRIT_NEAR = midiFlag("grants.critical.range", "5");
const FAIL_STR_DEX = ["str", "dex"].map((id) => ({ key: `system.abilities.${id}.save.roll.fail`, type: "override", value: "true" }));
// Midi 14.6.8's own table (lib/conditionRules.ts). Poisoned, exhaustion and blinded are left out: dnd5e and Midi read those from the actor's statuses.
const CONDITIONS = {
  frightened: [ATTACK_DIS, { key: "system.rolls.ability.check.mode", type: "add", value: "-1" }],
  paralyzed: [...FAIL_STR_DEX, GRANTS_ADV, CRIT_NEAR], unconscious: [...FAIL_STR_DEX, GRANTS_ADV, CRIT_NEAR],
  petrified: [...FAIL_STR_DEX, GRANTS_ADV], stunned: [...FAIL_STR_DEX, GRANTS_ADV],
  prone: [ATTACK_DIS, midiFlag("grants.advantage.attack.all", `${NEAR} <= 5`), midiFlag("grants.disadvantage.attack.all", `${NEAR} > 5`)],
  restrained: [ATTACK_DIS, GRANTS_ADV]
};
/** Midi's "Apply condition rules" only reaches effects of type "condition" (the token HUD's): a stun put by a spell or feature (CPR's Stunning
 *  Strike) is a plain effect with the status, and gave no advantage. Its changes with the missing rules added, or null: a condition effect
 *  (Midi's), the rule off, already done, nothing to add. A rule the effect carries itself is not repeated. */
export function conditionChanges(effect) {
  const midi = game.settings.get("midi-qol", "ConfigSettings");
  if (!midi?.optionalRulesEnabled || !midi.optionalRules?.conditionRules || effect.type === "condition" || effect.flags?.["midi-qol"]?.conditionRules) return null;
  const own = effect.system?.changes ?? [], seen = new Set(own.map((c) => `${c.key}|${c.value}`)), add = [];
  for (const c of [...(effect.statuses ?? [])].flatMap((s) => CONDITIONS[s] ?? [])) {
    const id = `${c.key}|${c.value}`;
    if (!seen.has(id)) { seen.add(id); add.push({ ...c }); }
  }
  return add.length ? [...own, ...add] : null;
}

/** dnd5e 6 leaves a prone creature its whole walking speed (it only stops it flying, swimming...) and counts on the player picking the
 *  Crawl movement. Prone halves the speed instead, on the sheet, the ruler, the reach and the autopilot; Crawl, which costs double, costs
 *  a prone creature the same as walking so it is not charged twice. */
export function slowProne() {
  CONFIG.DND5E?.conditionEffects?.halfMovement?.add("prone");
  const crawl = CONFIG.Token?.movement?.actions?.crawl, base = crawl?.getCostFunction;
  if (base) crawl.getCostFunction = (token, ...rest) => token?.actor?.statuses?.has?.("prone") ? (cost) => cost : base(token, ...rest);
}

export function registerHouseRules() {
  Hooks.on("preCreateActiveEffect", safeSync((effect) => {
    if (effect.parent?.documentName !== "Actor") return; // an item's own effect stays as written: its copy on the creature gets the rules
    const changes = conditionChanges(effect.toObject());
    if (changes) effect.updateSource({ "system.changes": changes, "flags.midi-qol.conditionRules": true });
  }));
  Hooks.on("preCreateActiveEffect", safeSync((effect) => {
    if (game.settings.get(MODULE_ID, "enlargeStrength") === false) return;
    const src = effect.toObject(); // the source form: conditions as strings, not dnd5e's Filter instances
    const changes = enlargeChanges(src.name, src.system?.changes ?? []);
    if (changes) effect.updateSource({ "system.changes": changes });
  }));
  Hooks.on("preCreateItem", safeSync((item) => { prepareOnCreate(item); }));
  Hooks.on("dnd5e.preUseActivity", safeSync((activity, usage, dialog) => { if (wantsSlotDialog(activity, usage)) dialog.configure = true; })); // after Midi's checkAutoConsume, before dnd5e opens or skips the dialog
  log("house rules on");
}
