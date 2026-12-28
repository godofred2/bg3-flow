// Spiritual Weapon, whatever the import (SRD, Plutonium, CPR): casting it gives the caster an item, "Spiritual Weapon: attack", that repeats
// the attack as a bonus action with no slot, for the minute the spell lasts. The item hangs from an effect on the caster and that one from
// the concentration when there is any (dnd5e's dependentOn), so ending either takes it away. ponytail: the weapon's 20 ft per turn are the
// table's to count (its token is no combatant), and Midi judges flanking and distance rules from the caster.
import { MODULE_ID, log, safe } from "./main.js";
import { turnStamp } from "./economy.js";

const L = (key, data) => data ? game.i18n.format(`BG3FLOW.${key}`, data) : game.i18n.localize(`BG3FLOW.${key}`);
const NAME = /^(spiritual weapon|arma espiritual)\b/i;
const ID = "bg3SpiritWeapon0";
const flagOf = (doc) => doc?.flags?.[MODULE_ID]?.spiritual;

/** A use that casts the spell: not CPR's repeat attack nor the SRD's "Move & Command", which spend no slot. */
export const isCast = (item, activity) => item?.type === "spell" && NAME.test(String(item.name ?? "").trim()) && !!activity && activity.consumption?.spellSlot !== false;

/** The repeat attack as item data. 1d8, one more every two levels above the 2nd. `freeOn`: the turn in which it is still part of the cast. */
export function attackItem({ spell, activity, level, freeOn = "" }) {
  return {
    name: L("Spiritual.Attack", { name: spell.name }), type: "feat", img: spell.img,
    system: {
      description: { value: `<p>${L("Spiritual.Hint")}</p>` },
      activities: { [ID]: {
        _id: ID, type: "attack", activation: { type: "bonus", override: true }, consumption: { spellSlot: false, targets: [] },
        range: { units: "any", override: true }, target: { affects: { type: "creature", count: "1" }, prompt: false, override: true },
        attack: { ability: activity?.spellcastingAbility || "spellcasting", type: { value: "melee", classification: "spell" } },
        damage: { includeBase: false, parts: [{ number: 1 + Math.max(0, Math.floor((level - 2) / 2)), denomination: 8, bonus: "@mod", types: ["force"] }] }
      } }
    },
    flags: { [MODULE_ID]: { spiritual: spell.uuid, freeOn } }
  };
}

/** midi-qol.RollComplete on the caster's client. Casting again replaces the weapon. */
export async function onCastSpiritual(workflow) {
  const { actor, activity } = workflow ?? {}, spell = workflow?.item;
  if (!actor || workflow.aborted || actor.type !== "character" || !isCast(spell, activity)) return;
  const mine = (docs) => [...(docs ?? [])].filter((d) => flagOf(d)).map((d) => d.id);
  const oldItems = mine(actor.items);
  if (oldItems.length) await actor.deleteEmbeddedDocuments("Item", oldItems); // before its effect: the GM's client would delete it a second time
  const oldEffects = mine(actor.effects);
  if (oldEffects.length) await actor.deleteEmbeddedDocuments("ActiveEffect", oldEffects);
  const held = [...(actor.effects ?? [])].find((e) => e.statuses?.has?.("concentrating") && [e.origin, e.flags?.dnd5e?.item?.uuid].includes(spell.uuid));
  const [effect] = await actor.createEmbeddedDocuments("ActiveEffect", [{
    name: spell.name, img: spell.img, origin: spell.uuid, transfer: false, duration: { value: 60, units: "seconds" },
    flags: { [MODULE_ID]: { spiritual: spell.uuid }, ...(held ? { dnd5e: { dependentOn: held.uuid } } : {}) }
  }]);
  // A plain summon only brings the weapon: the attack that comes with the cast is still owed. An attack cast, or CPR's follow-up, has made it.
  const owed = activity.type === "summon" && ![...(spell.system?.activities ?? [])].some((a) => a.type === "attack");
  const data = attackItem({ spell, activity, level: workflow.spellLevel || spell.system?.level || 2, freeOn: owed ? turnStamp() : "" });
  data.flags.dnd5e = { dependentOn: effect.uuid };
  const [item] = await actor.createEmbeddedDocuments("Item", [data]);
  await actor.system?.addFavorite?.({ type: "item", id: item.getRelativeUUID?.(actor) ?? `.Item.${item.id}` }); // at hand on the sheet's first page
  ui.notifications.info(L("Spiritual.Ready", { name: item.name }));
  log(`spiritual weapon: ${actor.name} can repeat the attack`);
}

/** midi-qol.AttackRollComplete: the cast's own attack is made; the next one costs the bonus action. */
export async function onAttackSpiritual(workflow) {
  if (workflow?.item?.flags?.[MODULE_ID]?.freeOn) await workflow.item.unsetFlag(MODULE_ID, "freeOn");
}

/** The floating weapon this item strikes with, on the scene in view: dnd5e's summon or CAT's. Null for any other item, or with no token. */
export function weaponToken(item) {
  const spell = flagOf(item);
  if (!spell) return null;
  const from = (a) => a?.flags?.dnd5e?.summon?.origin === spell || String(a?.flags?.cat?.summon?.sourceDocument ?? "").startsWith(spell);
  return (canvas?.tokens?.placeables ?? []).filter((t) => from(t.actor)).at(-1) ?? null;
}

export function registerSpiritual() {
  Hooks.on("midi-qol.RollComplete", safe(onCastSpiritual));
  Hooks.on("midi-qol.AttackRollComplete", safe(onAttackSpiritual));
  log("spiritual weapon on");
}
