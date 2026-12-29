// Feature 1: Midi automation preset and friend-or-foe target prompt.
import { MODULE_ID, log, safe } from "./main.js";
import { MIDI_PRESET, WORLD_PRESET, PRESET_VERSION, mergePreset, presetUnknownKeys, shouldPrompt, splitTargets, applyChoice, dispositionFilterFor } from "./rules.js";

const L = (key) => game.i18n.localize(`BG3FLOW.${key}`);

/** Write the BG3 preset into Midi QOL, Midi target confirmation and the rest of the stack (WORLD_PRESET, CAT's source order, players' tokens). */
export async function applyPreset() {
  const current = game.settings.get("midi-qol", "ConfigSettings") ?? {};
  const unknown = presetUnknownKeys(current, MIDI_PRESET);
  if (unknown.length) log("preset keys not found in this Midi version, skipped:", unknown);
  await game.settings.set("midi-qol", "ConfigSettings", mergePreset(current, MIDI_PRESET));

  if (game.settings.settings.has("midi-qol.TargetConfirmation")) {
    const tc = game.settings.get("midi-qol", "TargetConfirmation");
    if (tc && typeof tc === "object" && "enabled" in tc) {
      await game.settings.set("midi-qol", "TargetConfirmation", { ...tc, enabled: false });
    } else log("TargetConfirmation has an unexpected shape, skipped:", tc);
  }
  for (const [ns, key, value] of WORLD_PRESET) {
    if (game.settings.settings.has(`${ns}.${key}`)) await game.settings.set(ns, key, value);
    else log(`preset: no setting ${ns}.${key}, skipped`);
  }
  if (game.settings.settings.has("cat.automationSources")) { // Gambit's before CPR (10) and Midi (20)
    const sources = game.settings.get("cat", "automationSources"), gp = sources?.["gambits-premades"] ?? { pack: false }; // a new world does not list it until someone saves CAT's menu
    if (game.modules.get("gambits-premades")?.active) await game.settings.set("cat", "automationSources", { ...sources, "gambits-premades": { ...gp, enabled: true, priority: 5 } });
  }
  if (game.settings.settings.has("core.permissions")) { // summons a player casts (Spiritual Weapon) create tokens
    const perms = game.settings.get("core", "permissions") ?? {}, roles = perms.TOKEN_CREATE ?? [];
    await game.settings.set("core", "permissions", { ...perms, TOKEN_CREATE: [...new Set([...roles, 1, 2, 3, 4])] }); // player to GM
  }
  await game.settings.set(MODULE_ID, "presetVersion", PRESET_VERSION);
  ui.notifications.info(L("Preset.Done"));
}

/** ready, lead GM: a world that has not had this preset yet gets it without anyone pressing the button. Hand changes made after it stay. */
export async function applyPresetOnce() {
  if (!game.users.activeGM?.isSelf || (game.settings.get(MODULE_ID, "presetVersion") ?? 0) >= PRESET_VERSION) return;
  await applyPreset();
  ui.notifications.warn(L("Preset.Auto"), { permanent: true });
}

/** Settings-menu entry: opens a confirm dialog instead of rendering a window. */
export class PresetMenu extends foundry.applications.api.ApplicationV2 {
  async render() {
    await foundry.applications.api.DialogV2.confirm({
      window: { title: L("Preset.Title") },
      content: L("Preset.Confirm"),
      yes: { callback: () => applyPreset() }
    });
    return this;
  }
}

/** Ask the caster before the area is placed. Closing the dialog counts as "enemies", like BG3. */
async function promptFriendOrFoe() {
  const result = await foundry.applications.api.DialogV2.wait({
    window: { title: L("Targets.Title") },
    content: `<p>${L("Targets.Hint")}</p>`,
    rejectClose: false,
    buttons: [
      { action: "enemies", label: L("Targets.EnemiesOnly"), icon: "fas fa-skull", default: true },
      { action: "everyone", label: L("Targets.Everyone"), icon: "fas fa-users" }
    ]
  });
  return result === "everyone" ? "everyone" : "enemies";
}

/**
 * midi-qol.preTargetingV2: runs before Midi's target confirmation and before the template (region) exists,
 * so the Midi region behaviour is created with the chosen disposition filter and its entry triggers respect it.
 */
export async function onPreTargeting({ workflow, usage }) {
  const activity = workflow?.activity;
  if (usage?.midiOptions?.targetUuids?.length) return; // targets already decided (the autopilot's areas): nothing to ask
  if (!shouldPrompt({ choice: activity?.target?.affects?.choice, templateType: activity?.target?.template?.type })) return;
  // Midi forces its own confirmation dialog for "Allow choosing targets"; this is the documented way to skip it.
  workflow.workflowOptions.targetConfirmation = "none";
  if (usage?.midiOptions?.workflowOptions) usage.midiOptions.workflowOptions.targetConfirmation = "none";

  const choice = await promptFriendOrFoe();
  workflow.bg3flowChoice = choice;
  const filter = dispositionFilterFor(choice);
  // This activity is Midi's per-use clone; Midi reads its regionBehavior when it attaches the region behaviour.
  activity.updateSource({ "regionBehavior.dispositionFilter": filter });
  if (activity.regionBehavior) activity.regionBehavior.dispositionFilter = filter; // ponytail: in case updateSource does not re-initialise
  log(`friend-or-foe: ${choice}, region filter ${filter}`);
}

/** midi-qol.targetingComplete: apply the choice to the cast's own targets (saves rolled at cast time). */
export async function onTargetingComplete(workflow) {
  const choice = workflow.bg3flowChoice;
  if (!choice) return;
  const tokens = Array.from(workflow.targets ?? []);
  const targets = tokens.map((t) => ({ id: t.id, name: t.name, disposition: t.document.disposition }));
  const { friends, foes } = splitTargets(workflow.token?.document?.disposition ?? null, targets, workflow.token?.id ?? null);
  const keepIds = new Set(applyChoice({ choice, friends, foes }).map((t) => t.id));
  const kept = tokens.filter((t) => keepIds.has(t.id));
  workflow.setTargets(new Set(kept));                     // resets Midi's derived sets too
  canvas.tokens.setTargets(kept.map((t) => t.id));
  log(`friend-or-foe: ${choice}, keeping ${kept.length}/${tokens.length} targets`);
}

// Spells whose zone hurts whoever enters it or ends its turn there, and whose dnd5e data places the zone with nothing in it.
// ponytail: the one reported; Cloudkill and the like would need their own turn trigger next to the identifier.
const ZONES = new Set(["insect-plague"]);

/** The zone's repeat save: the spell's own (SRD 2014), or one made from the cast's save, once, kept on the item and hidden from the use dialog. */
async function repeatSave(cast) {
  const item = cast.item, find = () => [...item.system.activities].find((a) => a.id !== cast.id && a.type === "save" && a.activation?.type === "special");
  if (find()) return find();
  const { _id, ...data } = cast.toObject();
  await item.createActivity("save", { ...data, name: `${item.name}: ${L("Zone.Repeat")}`, behaviors: [], effects: [],
    activation: { type: "special", override: true }, consumption: { spellSlot: false, targets: [] }, duration: { units: "inst", concentration: false, override: true },
    range: { units: "any", override: true }, target: { template: { type: "" }, affects: { type: "creature", count: "1" }, prompt: false, override: true },
    midiProperties: { ...data.midiProperties, automationOnly: true, otherActivityCompatible: false } }, { renderSheet: false });
  return find();
}

/** createRegion (lead GM: players cannot write behaviours): the zone of a listed spell gets Midi's region rules, however it was cast (no slot,
 *  no concentration). CPR's version runs through CAT, and rules set up by hand on the activity through Midi: those are left alone.
 *  The cast itself has already rolled for whoever was inside, hence activationEntry false. */
export async function onCreateRegion(region) {
  const { activity: uuid, spellLevel } = region.flags?.dnd5e ?? {};
  if (!uuid || !game.users.activeGM?.isSelf) return;
  const cat = region.flags.cat ?? {};
  if (cat.activities?.length || cat.macros?.length) return;
  const cast = await fromUuid(uuid), item = cast?.item;
  if (!ZONES.has(item?.identifier) || cast.type !== "save" || cast.regionBehavior?.enabled) return;
  const repeat = await repeatSave(cast);
  if (!repeat) return;
  const behavior = (triggers, oncePerTurn) => ({ type: "midi-qol.regionActivity", name: item.name, system: {
    sourceItemUuid: item.uuid, sourceActorUuid: item.actor?.uuid ?? "", castLevel: spellLevel ?? item.system.level ?? 0,
    rules: triggers.map((trigger) => ({ trigger, action: "useActivity", targetUuid: repeat.uuid })),
    dispositionFilter: 0, excludeSource: false, oncePerTurn, activationEntry: false } });
  // 2024 saves once per turn in all; in 2014 entering (the first time in a turn) and ending the turn inside each ask for it.
  await region.createEmbeddedDocuments("RegionBehavior", item.system.source?.rules === "2024" ? [behavior(["entry", "turnEnd"], true)]
    : [behavior(["entry"], true), behavior(["turnEnd"], false)]);
  log(`zone rules: ${item.name}`);
}

export function registerAutomation() {
  Hooks.on("createRegion", safe(onCreateRegion));
  setTimeout(safe(applyPresetOnce), 0); // after the other modules' ready hooks: some register their settings there
  Hooks.on("midi-qol.preTargetingV2", safe(onPreTargeting));
  Hooks.on("midi-qol.targetingComplete", safe(onTargetingComplete));
}
