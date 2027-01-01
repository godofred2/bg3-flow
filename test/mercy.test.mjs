// Way of Mercy Monk: what addMercy puts on a sheet, and the two rules played at the table.
import { test } from "node:test";
import assert from "node:assert/strict";

const warns = [];
globalThis.Hooks = { once() {}, on() {}, callAll() {} };
globalThis.ui = { notifications: { info() {}, warn: (m) => warns.push(m) } };
globalThis.CONFIG = { DND5E: {} };
globalThis.game = { i18n: { localize: (k) => k, format: (k, d) => `${k}:${d.name}` }, user: { isGM: true }, users: [], combat: null, settings: { get() {}, set() {}, register() {}, registerMenu() {} } };
globalThis.foundry = { applications: { api: { ApplicationV2: class {}, DialogV2: {} } }, utils: { escapeHTML: (s) => s } };
const { martialDie, mercyItems, addMercy, onPreTargetingMercy, onRollCompleteMercy } = await import("../scripts/mercy.js");

const monk = (levels, { scale, items = [] } = {}) => ({ name: "Alysha", uuid: "A", classes: { monk: { system: { levels } } }, system: { scale: { monk: scale ?? {} } }, items,
  async createEmbeddedDocuments(_t, d) { this.items.push(...d.map((x) => ({ ...x, id: x.system.identifier }))); } });

test("the martial arts die follows the class's scale value under any name, else the level", () => {
  assert.equal(martialDie(monk(18, { scale: { "unarmored-movement": { value: 30 }, die: { faces: 10 } } })), "@scale.monk.die");
  assert.deepEqual([3, 5, 11, 17].map((l) => martialDie(monk(l))), ["1d4", "1d6", "1d8", "1d10"]);
});

test("mercyItems: healing by ki or free in the flurry; harm free only from 11, poison from 6", () => {
  const acts = (l) => mercyItems(monk(l), "ki1").map((i) => Object.values(i.system.activities).map((a) => [a.type, a.activation.type, a.consumption.targets[0]?.target ?? null]));
  assert.deepEqual(acts(18), [[["heal", "action", "ki1"], ["heal", "special", null]], [["damage", "special", "ki1"], ["damage", "special", null]]]);
  assert.equal(acts(5)[1].length, 1);
  assert.equal(mercyItems(monk(5), "k")[1].effects.length, 0); assert.deepEqual(mercyItems(monk(6), "k")[1].effects[0].statuses, ["poisoned"]);
  for (const i of mercyItems(monk(18), "k")) for (const id of Object.keys(i.system.activities)) assert.equal(id.length, 16);
});

test("addMercy: adds only what is missing, and nothing the second time; without ki it says so", async () => {
  const ult = { id: "u", type: "feat", name: "Hand of Ultimate Mercy", identifier: "hand-of-ultimate-mercy", system: { activities: [{ id: "old", type: "utility" }] },
    async createActivity(type, d) { this.system.activities.push({ id: "new", type, ...d }); }, async deleteActivity(id) { this.system.activities = this.system.activities.filter((a) => a.id !== id); } };
  const a = monk(18, { items: [{ id: "ki1", type: "feat", name: "Ki", identifier: "ki" }, ult] });
  assert.deepEqual(await addMercy(a), ["Hand of Healing", "Hand of Harm", "Hand of Ultimate Mercy"]);
  assert.deepEqual(ult.system.activities.map((x) => [x.type, x.consumption.targets.map((t) => t.value)]), [["heal", ["1", "5"]]]);
  assert.deepEqual(await addMercy(a), []); assert.equal(a.items.length, 4);
  assert.deepEqual(await addMercy(monk(18)), []); assert.equal(warns.length, 1);
});

test("Hand of Harm once per turn; the healing ends the condition picked, Ultimate Mercy all of them", async () => {
  game.combat = { started: true, id: "c", round: 1, turn: 0 };
  const actor = monk(18), harm = { workflow: { item: { identifier: "hand-of-harm" }, actor } };
  assert.equal(onPreTargetingMercy(harm), undefined);
  await onRollCompleteMercy(harm.workflow); assert.equal(onPreTargetingMercy(harm), false);
  game.combat.turn = 1; assert.equal(onPreTargetingMercy(harm), undefined);
  const ended = [], end = async (...x) => ended.push(x), hurt = { name: "T", document: { actor: { uuid: "T", statuses: new Set(["stunned", "prone"]) } } };
  const use = (identifier, lv, answer) => onRollCompleteMercy({ item: { identifier }, actor: monk(lv), targets: new Set([hurt]) }, { end, ask: async (_n, o) => (assert.deepEqual(o, ["stunned"]), answer) });
  await use("hand-of-healing", 18, "stunned"); await use("hand-of-healing", 18, null); await use("hand-of-healing", 5, "stunned"); await use("hand-of-ultimate-mercy", 18);
  assert.deepEqual(ended, [["T", ["stunned"]], ["T", ["stunned", "dead"]]]);
});
