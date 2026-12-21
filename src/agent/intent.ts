/** Reads hard limits from the user's own words, so they hold even if the model forgets them. */
import { Constraints, normaliseAllergen } from '../domain/rules.js';

const ALLERGEN_WORDS = 'peanuts?|groundnuts?|moongphali|mungfali|dairy|milk|lactose|gluten|wheat|eggs?|anda|soya?|sesame|tree ?nuts?|nuts|cashews?|almonds?|walnuts?|shellfish|seafood|prawns?|shrimp|mustard|fish';

export function extract(text: string): Constraints {
  const t = text.toLowerCase();
  const c: Constraints = {};
  const allergens = new Set<string>();
  const lists = [
    new RegExp(`(?:no|without|bina|avoid|can\'?t eat|cannot eat|allergic to|allergy to)\\s+((?:(?:${ALLERGEN_WORDS})(?:\\s*(?:,|and|or|aur)\\s*)?)+)`, 'g'),
    new RegExp(`\\b((?:${ALLERGEN_WORDS}))[\\s-]+(?:allergy|free|nahi|mat)\\b`, 'g'),
  ];
  for (const re of lists) for (const m of t.matchAll(re))
    for (const word of m[1].match(new RegExp(ALLERGEN_WORDS, 'g')) ?? []) allergens.add(normaliseAllergen(word));
  if (allergens.size) c.allergens = [...allergens];

  // Only statements about the person, so "one veg biryani" for a friend does not lock the cart.
  const self = /\b(?:i am|i'm|im|main|we are|we're)\s+(?:a\s+)?(?:pure\s+)?(jain|vegetarian|veg|eggetarian)\b/.exec(t);
  if (self) c.diet = self[1] === 'jain' ? 'jain' : self[1] === 'eggetarian' ? 'eggetarian' : 'veg';
  else if (/\bjain (food|only|meal)\b/.test(t)) c.diet = 'jain';
  else if (/\b(only veg|veg only|pure veg|sirf veg)\b/.test(t)) c.diet = 'veg';

  const money = /(?:under|below|within|less than|max(?:imum)?|budget(?: of| is)?)\s*(?:₹|rs\.?|inr)?\s*(\d{2,6})(?!\d|\s*(?:min|mins|minutes|km))/.exec(t)
    ?? /(?:₹|rs\.?\s*)?(\d{2,6})\s*(?:rs|rupees)?\s*(?:se kam|ke andar|tak)\b/.exec(t);
  if (money) c.max_total = Number(money[1]);
  const time = /(?:in|within|under|less than)\s*(\d{1,3})\s*(?:min|mins|minutes)\b/.exec(t) ?? /(\d{1,3})\s*(?:min|mins|minute)\s*(?:me|mein)\b/.exec(t);
  if (time) c.max_eta_min = Number(time[1]);
  return c;
}

/** The whole message must be an approval; "yes but make it two" is not one. */
export const isYes = (text: string) =>
  /^\s*(yes|yep|yeah|y|haan|han|ha ji|confirm|confirmed|place( the| my)? order|place it|go ahead|order it|kar do|order kar do)([\s,]+(please|go ahead|confirm|place it|place the order|kar do))?\s*[.!]*\s*$/i.test(text);
