// Shadow Martyr, Shield Master and Grudge-Bearer.
import { test } from "node:test";
import assert from "node:assert/strict";

const calls = []; const used = new Set();
globalThis.Hooks = { once() {}, on() {}, callAll() {} };
globalThis.ui = { notifications: { info() {}, warn: (m) => calls.push(["warn", m]) } };
globalThis.CONFIG = { DND5E: {}, Token: { movement: { actions: {} } } };
globalThis.ChatMessage = { create: async () => {} };
globalThis.game = { i18n: { localize: (k) => k, format: (k) => k }, user: { isGM: true, targets: new Set() }, users: { find: () => null }, combat: null, settings: { get: () => true, register() {}, registerMenu() {} } };
globalThis.foundry = { applications: { api: { ApplicationV2: class {}, DialogV2: {} } }, utils: { escapeHTML: (s) => s } };
globalThis.canvas = { grid: { size: 100 }, tokens: {} };
let contest = 5;
globalThis.MidiQOL = { hasUsedReaction: (a) => used.has(a.uuid), contestedRoll: async () => ({ result: contest }) };
const { registerSockets } = await import("../scripts/prompts.js");
registerSockets({ register() {}, executeAsGM: async (...a) => { calls.push(a); }, executeAsUser: async () => false }, { startEncounter() {} });
const F = await import("../scripts/feats.js");

const feat = (id, x = {}) => ({ type: "feat", name: id, uuid: `Item.${id}`, system: { identifier: id, ...x.system }, flags: x.flags ?? {} });
const shield = (equipped = true) => ({ type: "equipment", system: { type: { value: "shield" }, equipped, armor: { value: 2, magicalBonus: "1" } } });
const scene = { tokens: [], grid: { size: 100 } };
function tok(id, x, disposition, { items = [], flags = {}, type = "", hp = 10, size = "med" } = {}) {
  const d = { id, name: id, uuid: `T.${id}`, x, y: 0, width: 1, height: 1, disposition, parent: scene, actor: { uuid: `A.${id}`, name: id, items, flags, statuses: new Set(), system: { details: { type: { value: type } }, attributes: { hp: { value: hp } }, traits: { size }, skills: {} } } };
  d.object = { document: d, id }; return d;
}
const attack = (from, to, x = {}) => ({ activity: { type: "attack", actionType: "mwak", ...x }, actor: from.actor, token: from.object, targets: new Set([to.object]) });
const yes = { confirm: async () => true, see: () => true };

test("Shadow Martyr: the echo takes an attack on an ally; not on the knight, not from its own side, not unseen, spent or refused", async () => {
  const martyr = feat("shadow-martyr", { system: { uses: { max: "1", spent: 0 } } });
  const knight = tok("knight", 0, 1, { items: [martyr, feat("manifest-echo")] }), ally = tok("ally", 1000, 1), foe = tok("foe", 1100, -1);
  const echo = tok("echo", 200, 1, { flags: { cat: { summon: { owner: "A.knight", sourceDocument: "Item.manifest-echo.Activity.a" } } }, hp: 1 });
  scene.tokens = [knight, ally, foe, echo];
  const run = async (w, d = yes) => { calls.length = 0; await F.onPreAttackMartyr(w, d); return [...w.targets][0].id; };
  assert.equal(await run(attack(foe, ally)), "echo");
  assert.deepEqual(calls.map((c) => c[0]), ["spend", "moveToken"]);
  assert.deepEqual(calls[0].slice(1), ["A.knight", "Item.shadow-martyr"]);
  assert.ok(Math.abs(calls[1][2].x - 1000) <= 100 && calls[1][2].x !== 1100); // next to the ally, not on the foe
  assert.equal(await run(attack(foe, knight)), "knight");
  assert.equal(await run(attack(ally, foe)), "foe");
  assert.equal(await run(attack(foe, ally), { ...yes, see: () => false }), "ally");
  assert.equal(await run(attack(foe, ally), { ...yes, confirm: async () => false }), "ally");
  assert.deepEqual(calls, []);
  used.add("A.knight"); assert.equal(await run(attack(foe, ally)), "ally"); used.clear();
  martyr.system.uses.spent = 1; assert.equal(await run(attack(foe, ally)), "ally"); martyr.system.uses.spent = 0;
  echo.actor.system.attributes.hp.value = 0; assert.equal(await run(attack(foe, ally)), "ally");
});

test("Grudge-Bearer: advantage on the foe in round 1 only; the foe's opportunity attack at disadvantage, its turn's or legendary ones not", () => {
  const g = tok("g", 0, 1, { items: [feat("grudge-bearer", { flags: { "bg3-flow": { foe: "undead" } } })] }), zombie = tok("z", 100, -1, { type: "undead" }), wolf = tok("w", 100, -1, { type: "beast" });
  const run = (w) => { const out = []; w.attackRollModifierTracker = { advantage: { add: () => out.push("adv") }, disadvantage: { add: () => out.push("dis") } }; F.onAttackConfigGrudge(w); return out.join(); };
  const cz = { id: "c1", actor: zombie.actor, getFlag: () => null, flags: {} }, cg = { id: "c2", actor: g.actor, getFlag: () => null, flags: {} };
  const list = [cz, cg]; list.get = (id) => list.find((c) => c.id === id);
  game.combat = { started: true, round: 1, combatants: list, turns: list, turn: 1, combatant: cg, getFlag: () => null, flags: {} };
  game.settings.get = (m, k) => k !== "enableTurns"; // only the tracker's combatant acts
  assert.equal(run(attack(g, zombie)), "adv"); assert.equal(run(attack(g, wolf)), "");
  assert.equal(run(attack(zombie, g)), "dis"); assert.equal(run(attack(wolf, g)), "");
  assert.equal(run(attack(zombie, g, { activation: { type: "legendary" } })), "");
  game.combat.combatant = cz; assert.equal(run(attack(zombie, g)), "");
  assert.equal(run({ ...attack(zombie, g), workflowOptions: { "gambits-premades": { opportunityAttack: true } } }), "dis");
  game.combat.round = 2; assert.equal(run(attack(g, zombie)), "");
  game.combat = null; assert.equal(run(attack(g, zombie)), "");
});

test("Shield Master: the shield's bonus only when alone and equipped, taken off afterwards; no damage for the reaction on a passed save for half", async () => {
  const p = tok("p", 0, 1, { items: [feat("shield-master"), shield()] }), q = tok("q", 100, 1);
  const save = (targets, onSave = "half", ab = "dex") => ({ activity: { type: "save", save: { ability: new Set([ab]) }, damage: { onSave } }, item: { name: "x" }, targets: new Set(targets.map((t) => t.object)), saves: new Set(targets.map((t) => t.object)), superSavers: new Set(), semiSuperSavers: new Set() });
  calls.length = 0;
  let w = save([p]); await F.onPreTargetSaveShield(p.object, w); assert.deepEqual(calls, [["shieldSave", "A.p", 3]]);
  await F.onPostCheckSavesShield(w, yes); assert.deepEqual(calls.slice(1), [["shieldSave", "A.p", 0], ["spend", "A.p", null]]); assert.ok(w.semiSuperSavers.has(p.object));
  calls.length = 0;
  await F.onPreTargetSaveShield(p.object, save([p, q])); await F.onPreTargetSaveShield(p.object, save([p], "half", "wis")); await F.onPreTargetSaveShield(q.object, save([q])); assert.deepEqual(calls, []);
  for (const [x, d] of [[save([p], "none"), yes], [save([p]), { confirm: async () => false }], [save([q]), yes]]) { await F.onPostCheckSavesShield(x, d); assert.equal(x.semiSuperSavers.size, 0); }
  p.actor.items[1].system.equipped = false; assert.equal(F.shieldBonus(p.actor), 0);
  w = save([p]); await F.onPostCheckSavesShield(w, yes); assert.equal(w.semiSuperSavers.size, 0);
});

test("Shield Master's shove: a won contest knocks prone or pushes 5 ft away; a tie, a giant or no shield does nothing", async () => {
  const p = tok("p", 0, 1, { items: [shield()] }), z = tok("z", 100, -1), big = tok("b", 100, -1, { size: "huge" });
  const run = async (t, pick) => { calls.length = 0; await F.onRollCompleteShove({ activity: { id: "bg3ShieldShove00" }, actor: p.actor, token: p.object, targets: new Set([t.object]) }, { choose: async () => pick }); return calls.map((c) => c[0]).join(); };
  assert.equal(await run(z, "prone"), "prone");
  assert.equal(await run(z, "push"), "moveToken"); assert.deepEqual(calls[0][2], { x: 200, y: 0 });
  contest = 0; assert.equal(await run(z, "prone"), ""); contest = 5;
  assert.equal(await run(big, "prone"), "warn");
  p.actor.items = []; assert.equal(await run(z, "prone"), "warn");
});
