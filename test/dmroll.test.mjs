// The DM's word on an attack roll: advantage, disadvantage, a straight roll or a bonus, set on the token's HUD.
import { test } from "node:test";
import assert from "node:assert/strict";

globalThis.Hooks = { once() {}, on() {}, callAll() {} };
globalThis.ui = { notifications: { info() {}, warn(m) { warned.push(m); } } };
globalThis.CONFIG = { DND5E: {} };
const warned = [];
let answer = null;
globalThis.Roll = { validate: (f) => !/oops/.test(f) };
globalThis.game = {
  i18n: { localize: (k) => k, format: (k, d) => `${k}:${JSON.stringify(d)}` },
  user: { isGM: true }, settings: { get: () => true, register() {}, registerMenu() {} }
};
globalThis.foundry = { applications: { api: { ApplicationV2: class {}, DialogV2: { wait: async () => answer } } }, utils: { escapeHTML: (s) => s } };

const { setDmRoll, onPreAttackDm, onPreRollAttackDm, onAttackCompleteDm, onRenderTokenHUD } = await import("../scripts/dmroll.js");

function token(flag) {
  const f = { dmRoll: flag };
  return { name: "Goblin", f, getFlag: (m, k) => f[k], setFlag: async (m, k, v) => { f[k] = v; }, unsetFlag: async (m, k) => { delete f[k]; } };
}
const flow = (doc) => { const modes = []; return { token: { document: doc }, modes, attackRollModifierTracker: { setFinalMode: (...a) => modes.push(a) } }; };

test("the dialog's answer is stored; 'by the rules' without a bonus clears it; a closed dialog and a bad formula change nothing", async () => {
  const t = token();
  answer = { mode: "adv", bonus: " 1d4 ", keep: true };
  await setDmRoll(t); assert.deepEqual(t.f.dmRoll, { mode: "adv", bonus: "1d4", keep: true });
  answer = null; await setDmRoll(t); assert.equal(t.f.dmRoll.mode, "adv");
  answer = { mode: "dis", bonus: "oops", keep: false };
  await setDmRoll(t); assert.equal(t.f.dmRoll.mode, "adv"); assert.equal(warned.length, 1);
  answer = { mode: "rules", bonus: "", keep: true };
  await setDmRoll(t); assert.equal(t.f.dmRoll, undefined);
});

test("the mode is final: advantage 1, disadvantage -1, straight 0; 'by the rules' leaves Midi's verdict", () => {
  for (const [mode, value] of [["adv", 1], ["dis", -1], ["flat", 0]]) {
    const w = flow(token({ mode, bonus: "", keep: false })); onPreAttackDm(w);
    assert.equal(w.modes[0][0], value);
  }
  const w = flow(token({ mode: "rules", bonus: "2", keep: false })); onPreAttackDm(w);
  assert.equal(w.modes.length, 0); assert.equal(w.bg3flowDm.bonus, "2");
  const none = flow(token()); onPreAttackDm(none); assert.equal(none.modes.length, 0); assert.equal(none.bg3flowDm, undefined);
  onPreAttackDm({}); // no token: nothing
});

test("the bonus joins the attack roll's parts, a penalty and dice included", () => {
  const config = { workflow: { bg3flowDm: { bonus: "-2" } }, rolls: [{ parts: ["@mod"] }, {}] };
  onPreRollAttackDm(config);
  assert.deepEqual(config.rolls.map((r) => r.parts), [["@mod", "(-2)"], ["(-2)"]]);
  const other = { rolls: [{ parts: ["@mod"] }] }; onPreRollAttackDm(other); assert.deepEqual(other.rolls[0].parts, ["@mod"]);
});

test("one attack spends it, 'until removed' stays; an attack rolled before it was set does not spend it", async () => {
  const once = token({ mode: "adv", bonus: "", keep: false }), w = flow(once);
  await onAttackCompleteDm(w); assert.ok(once.f.dmRoll);
  onPreAttackDm(w); await onAttackCompleteDm(w); assert.equal(once.f.dmRoll, undefined);
  const kept = token({ mode: "dis", bonus: "", keep: true }), k = flow(kept);
  onPreAttackDm(k); await onAttackCompleteDm(k); assert.ok(kept.f.dmRoll);
});

test("the HUD button is the DM's only", () => {
  const html = []; const col = { insertAdjacentHTML: (p, h) => html.push(h), querySelector: () => null };
  const app = { document: token({ mode: "adv" }) }, root = { querySelector: () => col };
  onRenderTokenHUD(app, root); assert.match(html[0], /bg3-dm-roll active/);
  game.user.isGM = false; onRenderTokenHUD(app, root); assert.equal(html.length, 1); game.user.isGM = true;
});
