// Spiritual Weapon's repeat attack, and Prone's half speed, against stubbed Foundry globals.
import { test } from "node:test";
import assert from "node:assert/strict";

globalThis.Hooks = { once() {}, on() {}, callAll() {} };
globalThis.ui = { notifications: { info() {}, warn() {} } };
globalThis.CONFIG = { DND5E: {} };
globalThis.canvas = { tokens: { placeables: [] } };
globalThis.game = {
  i18n: { localize: (k) => k, format: (k, d) => `${k}:${JSON.stringify(d)}` },
  user: { isGM: false }, users: [], combat: { started: true, id: "c", round: 2, turn: 1 },
  settings: { get() {}, set() {}, register() {}, registerMenu() {} }
};
globalThis.foundry = { applications: { api: { ApplicationV2: class {}, DialogV2: {} } }, utils: { escapeHTML: (s) => s } };
const { isCast, onCastSpiritual, onAttackSpiritual, weaponToken } = await import("../scripts/spiritual.js");
const { costOf } = await import("../scripts/economy.js");
const { slowProne } = await import("../scripts/houserules.js");

const summon = { type: "summon", consumption: { spellSlot: true }, spellcastingAbility: "wis" };
const repeat = { type: "attack", consumption: { spellSlot: false } };
const spellOf = (activities) => ({ type: "spell", name: "Spiritual Weapon", uuid: "Actor.a.Item.s", img: "x", system: { level: 2, activities } });
function cleric() {
  const a = { type: "character", name: "Cleric", items: [], effects: [], n: 0 };
  a.createEmbeddedDocuments = async (kind, [d]) => { const doc = { ...d, id: `n${++a.n}`, uuid: `Actor.a.${kind}.n${a.n}`, unsetFlag: async (m, k) => { delete doc.flags[m][k]; } }; (kind === "Item" ? a.items : a.effects).push(doc); return [doc]; };
  a.deleteEmbeddedDocuments = async (kind, ids) => { const k = kind === "Item" ? "items" : "effects"; a[k] = a[k].filter((d) => !ids.includes(d.id)); };
  return a;
}

test("isCast: the use that casts it, in English or Spanish; not CPR's repeat attack, the SRD's Move & Command, nor another spell", () => {
  const spell = spellOf([]);
  assert.equal(isCast(spell, summon), true);
  assert.equal(isCast({ ...spell, name: "Arma espiritual" }, { type: "summon", consumption: {} }), true);
  assert.equal(isCast(spell, repeat), false);
  assert.equal(isCast({ ...spell, name: "Bless" }, summon), false);
  assert.equal(isCast({ ...spell, type: "feat" }, summon), false);
});

test("onCastSpiritual: the caster gets a bonus-action attack with the slot's dice, tied to the spell's effect; the cast's own attack is free this turn, once; casting again replaces it", async () => {
  const actor = cleric(), spell = spellOf([summon]);
  await onCastSpiritual({ actor, item: spell, activity: summon, spellLevel: 4 });
  const [item] = actor.items, [activity] = Object.values(item.system.activities);
  assert.equal(activity.activation.type, "bonus");
  assert.equal(activity.attack.ability, "wis");
  assert.equal(activity.damage.parts[0].number, 2);
  assert.equal(item.flags.dnd5e.dependentOn, actor.effects[0].uuid);
  const used = { ...activity, item };
  assert.equal(costOf(used), "free");
  await onAttackSpiritual({ item });
  assert.equal(costOf(used), "bonus");
  await onCastSpiritual({ actor, item: spell, activity: summon, spellLevel: 2 });
  assert.equal(actor.items.length, 1); assert.equal(actor.effects.length, 1);
  assert.equal(Object.values(actor.items[0].system.activities)[0].damage.parts[0].number, 1);
  game.combat.turn = 2;
  assert.equal(costOf({ ...activity, item: actor.items[0] }), "bonus"); // an unused free attack does not outlive its turn
});

test("onCastSpiritual: with an attack of its own (CPR) nothing is owed; concentration holds the effect; an aborted cast or a monster gets nothing", async () => {
  const actor = cleric(), spell = spellOf([summon, repeat]);
  actor.effects.push({ id: "conc", uuid: "Actor.a.ActiveEffect.conc", origin: spell.uuid, statuses: new Set(["concentrating"]) });
  await onCastSpiritual({ actor, item: spell, activity: summon });
  assert.equal(actor.items[0].flags["bg3-flow"].freeOn, "");
  assert.equal(actor.effects.at(-1).flags.dnd5e.dependentOn, "Actor.a.ActiveEffect.conc");
  const other = cleric();
  await onCastSpiritual({ actor: other, item: spell, activity: summon, aborted: true });
  await onCastSpiritual({ actor: Object.assign(other, { type: "npc" }), item: spell, activity: summon });
  assert.equal(other.items.length, 0);
});

test("weaponToken: the summon of this very spell, dnd5e's or CAT's; null for any other item", () => {
  const item = { flags: { "bg3-flow": { spiritual: "Actor.a.Item.s" } } };
  const t = (flags) => ({ actor: { flags } });
  const other = t({ dnd5e: { summon: { origin: "Actor.b.Item.s" } } }), srd = t({ dnd5e: { summon: { origin: "Actor.a.Item.s" } } }), cat = t({ cat: { summon: { sourceDocument: "Actor.a.Item.s" } } });
  canvas.tokens.placeables = [other]; assert.equal(weaponToken(item), null);
  canvas.tokens.placeables = [other, srd]; assert.equal(weaponToken(item), srd);
  canvas.tokens.placeables = [cat, other]; assert.equal(weaponToken(item), cat);
  assert.equal(weaponToken({ flags: {} }), null);
});

test("slowProne: Prone is a half-speed condition for dnd5e, and crawling is not charged twice", () => {
  CONFIG.DND5E.conditionEffects = { halfMovement: new Set() };
  CONFIG.Token = { movement: { actions: { crawl: { getCostFunction: () => (cost, _f, _t, distance) => cost + distance } } } };
  slowProne();
  assert.ok(CONFIG.DND5E.conditionEffects.halfMovement.has("prone"));
  const cost = (statuses) => CONFIG.Token.movement.actions.crawl.getCostFunction({ actor: { statuses: new Set(statuses) } })(5, null, null, 5);
  assert.equal(cost(["prone"]), 5); assert.equal(cost([]), 10);
});
