// Runs the Foundry-facing hooks against minimal stubs of the globals they touch.
import { test } from "node:test";
import assert from "node:assert/strict";

const calls = { setTargets: null, dialog: "enemies" };
globalThis.Hooks = { once() {}, on() {} };
globalThis.ui = { notifications: { info() {}, warn() {} } };
globalThis.canvas = { tokens: { setTargets: (ids) => { calls.setTargets = ids; } } };
globalThis.game = { i18n: { localize: (k) => k }, user: { isGM: true }, settings: { get() {}, set() {}, settings: new Map() } };
globalThis.foundry = {
  applications: { api: { ApplicationV2: class {}, DialogV2: { wait: async () => calls.dialog } } },
  utils: { escapeHTML: (s) => s }
};

const token = (id, name, disposition) => ({ id, name, document: { disposition } });
const cleric = token("a", "Cleric", 1), villager = token("v", "Villager", 1), goblin = token("g", "Goblin", -1);

function workflow(targets, { choice = true, templateType = "radius" } = {}) {
  return {
    token: cleric, targets: new Set(targets), workflowOptions: {},
    activity: {
      target: { affects: { choice }, template: { type: templateType } },
      regionBehavior: { dispositionFilter: -1 },
      sourceUpdates: [],
      updateSource(d) { this.sourceUpdates.push(d); }
    },
    setTargets(set) { this.targets = new Set(set); }
  };
}

const { onPreTargeting, onTargetingComplete } = await import("../scripts/automation.js");

test("enemies only: silences Midi confirmation, sets filter -1 before placement, drops allies but not the caster", async () => {
  calls.dialog = "enemies";
  const w = workflow([cleric, villager, goblin]);
  const usage = { midiOptions: { workflowOptions: {} } };
  await onPreTargeting({ workflow: w, usage });
  assert.equal(w.workflowOptions.targetConfirmation, "none");
  assert.equal(usage.midiOptions.workflowOptions.targetConfirmation, "none");
  assert.deepEqual(w.activity.sourceUpdates, [{ "regionBehavior.dispositionFilter": -1 }]);
  assert.equal(w.activity.regionBehavior.dispositionFilter, -1);
  await onTargetingComplete(w);
  assert.deepEqual([...w.targets].map((t) => t.id), ["a", "g"]);
  assert.deepEqual(calls.setTargets, ["a", "g"]);
});

test("everyone: filter 0, keeps all", async () => {
  calls.dialog = "everyone";
  const w = workflow([villager, goblin]);
  await onPreTargeting({ workflow: w, usage: {} });
  assert.deepEqual(w.activity.sourceUpdates, [{ "regionBehavior.dispositionFilter": 0 }]);
  assert.equal(w.activity.regionBehavior.dispositionFilter, 0);
  await onTargetingComplete(w);
  assert.equal(w.targets.size, 2);
});

test("dialog closed: counts as enemies only", async () => {
  calls.dialog = null;
  const w = workflow([villager, goblin]);
  await onPreTargeting({ workflow: w, usage: {} });
  assert.equal(w.activity.regionBehavior.dispositionFilter, -1);
});

test("no choice flag: untouched", async () => {
  calls.setTargets = null;
  const w = workflow([villager, goblin], { choice: false });
  await onPreTargeting({ workflow: w, usage: {} });
  assert.equal(w.workflowOptions.targetConfirmation, undefined);
  assert.deepEqual(w.activity.sourceUpdates, []);
  await onTargetingComplete(w);
  assert.equal(w.targets.size, 2);
  assert.equal(calls.setTargets, null);
});

test("no friend-or-foe prompt for a use whose targets are already fixed (the autopilot's areas)", async () => {
  const w = { activity: { target: { affects: { choice: true }, template: { type: "sphere" } }, updateSource() {} }, workflowOptions: {} };
  let prompted = false;
  globalThis.foundry.applications.api.DialogV2.wait = async () => { prompted = true; return "enemies"; };
  await onPreTargeting({ workflow: w, usage: { midiOptions: { targetUuids: ["T.rogue"] } } });
  assert.equal(prompted, false);
  assert.equal(w.bg3flowChoice, undefined);
});

test("applyPresetOnce: a world without the preset gets it once, from the lead GM only; settings that are not there are skipped, other permissions and sources stay", async () => {
  const { applyPresetOnce } = await import("../scripts/automation.js");
  const old = game.settings, users = game.users;
  const store = { "midi-qol.ConfigSettings": { consumeResource: "none", optionalRulesEnabled: false, mine: 1 }, "dnd5e.allowSummoning": false, "cat.automationSources": { "gambits-premades": { enabled: true, priority: 70, pack: false }, "chris-premades": { priority: 10 } }, "core.permissions": { TOKEN_CREATE: [3, 4], ACTOR_CREATE: [4] }, "bg3-flow.presetVersion": 0 };
  let writes = 0;
  game.settings = { settings: new Map(Object.keys(store).map((k) => [k, {}])), get: (n, k) => store[`${n}.${k}`], set: async (n, k, v) => { writes++; store[`${n}.${k}`] = v; } };
  game.users = { activeGM: { isSelf: false } };
  game.modules = { get: () => ({ active: true }) };
  await applyPresetOnce(); assert.equal(writes, 0);
  game.users.activeGM.isSelf = true;
  await applyPresetOnce();
  assert.deepEqual(store["midi-qol.ConfigSettings"], { consumeResource: "both", optionalRulesEnabled: true, mine: 1 });
  assert.equal(store["dnd5e.allowSummoning"], true);
  assert.ok(!("dae.expiryAction" in store));
  assert.equal(store["cat.automationSources"]["gambits-premades"].priority, 5); assert.equal(store["cat.automationSources"]["chris-premades"].priority, 10);
  assert.deepEqual(store["core.permissions"].ACTOR_CREATE, [4]); assert.deepEqual([...store["core.permissions"].TOKEN_CREATE].sort(), [1, 2, 3, 4]);
  const n = writes; await applyPresetOnce(); assert.equal(writes, n);
  store["cat.automationSources"] = { "chris-premades": { priority: 10 } }; store["bg3-flow.presetVersion"] = 0; // a new world: CAT does not list Gambit's yet
  await applyPresetOnce();
  assert.deepEqual(store["cat.automationSources"]["gambits-premades"], { pack: false, enabled: true, priority: 5 });
  game.settings = old; game.users = users;
});

test("onCreateRegion: a plain Insect Plague's zone gets Midi's rules (entering once per turn, and ending the turn, apart: 2014, also for a 2024 copy), its missing repeat save is added once, and a zone CAT or Midi already runs is left alone", async () => {
  const { onCreateRegion } = await import("../scripts/automation.js");
  const users = game.users, from = globalThis.fromUuid;
  game.users = { activeGM: { isSelf: true } };
  const setup = ({ rules = "2014", repeat = true, identifier = "insect-plague", regionBehavior } = {}) => {
    const cast = { id: "cast", type: "save", uuid: "I.cast", activation: { type: "action" }, regionBehavior, toObject: () => ({ _id: "cast", type: "save", save: { ability: ["con"] }, damage: { parts: [1] }, behaviors: [1], consumption: { spellSlot: true } }) };
    const item = { name: "Insect Plague", uuid: "I", identifier, actor: { uuid: "A" }, system: { level: 5, source: { rules }, activities: [cast] }, made: [],
      async createActivity(type, data) { this.made.push(data); this.system.activities.push({ id: "new", uuid: "I.new", type, activation: data.activation }); } };
    if (repeat) item.system.activities.push({ id: "rep", uuid: "I.rep", type: "save", activation: { type: "special" } });
    cast.item = item;
    globalThis.fromUuid = async (u) => (u === "I.cast" ? cast : null);
    return item;
  };
  const region = (cat) => ({ flags: { dnd5e: { activity: "I.cast", spellLevel: 6 }, ...(cat ? { cat } : {}) }, made: [], async createEmbeddedDocuments(_t, d) { this.made.push(...d); } });
  const run = async (r) => { await onCreateRegion(r); return r.made.map((b) => b.system); };

  setup();
  let got = await run(region());
  assert.deepEqual(got.map((s) => [s.rules.map((r) => r.trigger).join(), s.oncePerTurn]), [["entry", true], ["turnEnd", false]]);
  assert.ok(got.every((s) => s.rules.every((r) => r.targetUuid === "I.rep") && s.castLevel === 6 && s.dispositionFilter === 0 && s.excludeSource === false && s.activationEntry === false && s.sourceActorUuid === "A"));

  const item = setup({ rules: "2024", repeat: false });
  got = await run(region());
  assert.deepEqual(got.map((s) => [s.rules.map((r) => r.trigger).join(), s.oncePerTurn, s.rules[0].targetUuid]), [["entry", true, "I.new"], ["turnEnd", false, "I.new"]]);
  assert.equal(item.made[0]._id, undefined); assert.equal(item.made[0].consumption.spellSlot, false); assert.deepEqual(item.made[0].damage, { parts: [1] });
  await run(region()); assert.equal(item.made.length, 1); // cast again: the same activity

  setup(); assert.deepEqual(await run(region({ activities: [{ uuid: "x" }] })), []); // CPR's version
  setup({ regionBehavior: { enabled: true } }); assert.deepEqual(await run(region()), []); // set up by hand
  setup({ identifier: "fireball" }); assert.deepEqual(await run(region()), []);
  setup(); game.users.activeGM.isSelf = false; assert.deepEqual(await run(region()), []);
  game.users = users; globalThis.fromUuid = from;
});
