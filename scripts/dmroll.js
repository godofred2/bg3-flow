// The DM's word on an attack roll: a button only the DM sees on any token's HUD sets advantage, disadvantage, a straight roll or a bonus
// for that creature's next attack, or for every attack until removed. It is final: flanking, conditions and the rest do not count against
// it. Kept in the token's flags.bg3-flow.dmRoll, read by whichever client rolls. ponytail: where dnd5e's attack dialog opens (thrown
// weapons), the button pressed there still decides the mode, as Midi has it; the DM's is the one highlighted.
import { MODULE_ID, log, safe, safeSync } from "./main.js";

const L = (key, data) => data ? game.i18n.format(`BG3FLOW.${key}`, data) : game.i18n.localize(`BG3FLOW.${key}`);
const MODES = { adv: 1, dis: -1, flat: 0 }; // dnd5e's D20Roll.ADV_MODE; "rules" leaves Midi's verdict (a bonus alone)
const flagOf = (doc) => doc?.getFlag?.(MODULE_ID, "dmRoll") ?? null;
const docOf = (workflow) => workflow?.token?.document ?? workflow?.token;

async function askDm(doc) {
  const now = flagOf(doc) ?? {};
  const pick = (mode) => (ev, button) => ({ mode, bonus: button.form.elements.bonus.value, keep: button.form.elements.keep.checked });
  return foundry.applications.api.DialogV2.wait({
    window: { title: L("DmRoll.Title", { name: doc.name }) },
    content: `<p>${L("DmRoll.Hint")}</p>
      <label>${L("DmRoll.Bonus")} <input type="text" name="bonus" placeholder="2, -5, 1d4" value="${foundry.utils.escapeHTML(now.bonus ?? "")}"></label>
      <label><input type="checkbox" name="keep" ${now.keep ? "checked" : ""}> ${L("DmRoll.Keep")}</label>`,
    buttons: [["adv", "Advantage"], ["dis", "Disadvantage"], ["flat", "Flat"], ["rules", "Rules"]]
      .map(([mode, key]) => ({ action: mode, label: L(`DmRoll.${key}`), default: mode === (now.mode ?? "rules"), callback: pick(mode) })),
    rejectClose: false
  });
}

/** The HUD button: ask and store it. "By the rules" with no bonus removes it; closing the dialog changes nothing. */
export async function setDmRoll(doc) {
  const r = await askDm(doc);
  if (!r?.mode) return;
  const bonus = String(r.bonus ?? "").trim();
  if (bonus && !Roll.validate(bonus)) { ui.notifications.warn(L("DmRoll.BadBonus", { bonus })); return; }
  if (r.mode === "rules" && !bonus) { if (flagOf(doc)) await doc.unsetFlag(MODULE_ID, "dmRoll"); return; }
  await doc.setFlag(MODULE_ID, "dmRoll", { mode: r.mode, bonus, keep: !!r.keep });
}

/** midi-qol.preAttackRollConfig: Midi has its verdict on advantage and the roll is not made yet. */
export function onPreAttackDm(workflow) {
  const flag = flagOf(docOf(workflow));
  if (!flag) return;
  workflow.bg3flowDm = flag;
  if (flag.mode in MODES) workflow.attackRollModifierTracker?.setFinalMode(MODES[flag.mode], MODULE_ID, L("DmRoll.Source"));
  log(`dm roll: ${docOf(workflow).name} ${flag.mode} ${flag.bonus}`);
}

/** dnd5e.preRollAttack: the bonus is one more term of the attack roll. */
export function onPreRollAttackDm(config) {
  const bonus = config?.workflow?.bg3flowDm?.bonus;
  if (bonus) for (const roll of config.rolls ?? []) roll.parts = [...(roll.parts ?? []), `(${bonus})`];
}

/** midi-qol.AttackRollComplete: "next attack only" is spent by the attack that used it. */
export async function onAttackCompleteDm(workflow) {
  if (workflow?.bg3flowDm && !workflow.bg3flowDm.keep) await docOf(workflow)?.unsetFlag(MODULE_ID, "dmRoll");
  if (workflow) workflow.bg3flowDm = undefined;
}

/** renderTokenHUD: a scales button, lit while something is set. The DM's only. */
export function onRenderTokenHUD(app, html) {
  const root = html?.querySelector ? html : html?.[0];
  const doc = app.object?.document ?? app.document, col = root?.querySelector(".col.left");
  if (!game.user.isGM || !doc || !col) return;
  col.insertAdjacentHTML("beforeend", `<button type="button" class="control-icon bg3-dm-roll${flagOf(doc) ? " active" : ""}" data-tooltip="${L("DmRoll.Button")}"><i class="fa-solid fa-scale-unbalanced"></i></button>`);
  col.querySelector(".bg3-dm-roll")?.addEventListener("click", safe(() => setDmRoll(doc)));
}

export function registerDmRoll() {
  Hooks.on("midi-qol.preAttackRollConfig", safeSync(onPreAttackDm));
  Hooks.on("dnd5e.preRollAttack", safeSync(onPreRollAttackDm));
  Hooks.on("midi-qol.AttackRollComplete", safe(onAttackCompleteDm));
  Hooks.on("renderTokenHUD", safeSync(onRenderTokenHUD));
  log("dm roll on");
}
