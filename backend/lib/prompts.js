// Gemini image prompts for the virtual try-on.
//
// Target model: gemini-3.1-flash-image ("Nano Banana 2"), via generateContent
// with the prompt as part 1, the customer photo as part 2 and the garment
// reference as part 3.
// Fallback:     gemini-2.5-flash-image
//
// Plain JS on purpose — this ships straight to a nodejs22 Cloud Function with no
// build step, so type annotations would be a syntax error at deploy time.
//
// Written for THIS model rather than ported verbatim from the gpt-image prompts:
//
//   • The two references are named once, up front, and then referred to by
//     those names. Gemini reads the parts in order, and the failure mode that
//     actually costs us — rendering the model from the garment photo instead of
//     the customer — is a reference-attribution failure, so attribution is
//     stated first and repeated last.
//   • Constraints are grouped under headings and phrased as a scene the model
//     is producing, not as a flat wall of prohibitions. Gemini follows a
//     described photograph far more reliably than a list of negations, so each
//     section says what the picture IS before it says what it must not be.
//   • The absolute rules are still stated negatively at the end, because that
//     is where a long prompt's attention lands hardest.
//
// Design priorities, in order:
// 1. Preserve the customer's identity — including from a poor-quality photo.
// 2. Replicate the garment accurately.
// 3. Present the customer attractively through posture, expression,
//    lighting, camera position, and professional styling.
// 4. Never create a slimmer or muscular replacement body.
//
// ── Why the identity sections are shaped the way they are ─────────────────
// The complaint this prompt exists to answer is that the returned face reads as
// "someone like me" rather than me. Three things caused it, and only the third
// is a prompt problem:
//
//   1. The client downscaled the customer's photograph to a 1024px long edge,
//      which left a head roughly 140px tall — the eyes, nostrils and lip edges
//      already dissolved before the request was sent. Fixed in assets/vto.js;
//      it now sends 2048px.
//   2. The render comes back at 1K, which is tight for a face. Raising it to
//      2K was tried and reverted: it doubled generation time (18s to 33s) for
//      detail a shopper glances at, and the wait is the expensive part. Input
//      resolution was always the larger lever anyway — see the note on
//      IMAGE_SIZE in api/virtual-tryon.js.
//   3. This prompt asked for two incompatible things. "Preserve the exact face"
//      sat beside "give the person a warm, confident smile", "light the face
//      attractively" and "improve focus and noise" — every one of which
//      requires the face to be re-synthesised, which is precisely where an
//      identity goes. A generative model resolves that conflict by producing a
//      competent, good-looking, generic face.
//
// So the prompt now:
//   • frames the job as an EDIT of the customer's photograph rather than the
//     creation of a new portrait. This is the single largest lever: "create a
//     photograph of this person" invites synthesis, "replace the clothing in
//     this photograph" does not.
//   • names the face's geometry as fixed MEASUREMENTS rather than as an
//     impression to be honoured. "Preserve facial structure" is agreeable and
//     unfalsifiable; "hold the distance between the eyes relative to the width
//     of the face" is checkable.
//   • demotes the smile so it can never restructure a mouth, and says outright
//     that a neutral expression on the right face beats a warm one on the
//     wrong face.
//   • names the specific ways a model beautifies — symmetry, narrowing,
//     lightening, de-ageing, thicker hair, erased marks — because a list of
//     concrete edits is refused far more reliably than "do not beautify".
//   • ends on a comparison step. The final lines of a long prompt are where
//     attention lands hardest, and that is worth spending on a self-check
//     against IMAGE 1 rather than on another restatement.

// Set VTO_BRAND_NAME to name the store in the prompt. It is reduced to letters,
// digits and a few separators and capped at 40 characters.
const BRAND_NAME = String(process.env.VTO_BRAND_NAME || "")
  .replace(/[^\p{L}\p{N} &.'-]/gu, "").trim().slice(0, 40);
const BRAND = BRAND_NAME ? `the ${BRAND_NAME} apparel brand` : "an apparel brand";

const FIT_NOTES = {
  oversized:
    "Cut: OVERSIZED. Dropped shoulder seams below the natural shoulder point, generous room through the chest and waist, sleeves extending past mid-bicep, and the hem falling low on the hip. Preserve the intended oversized silhouette; do not make it fitted or excessively baggy.",

  fitted:
    "Cut: FITTED. Shoulder seams align with the natural shoulder points. The garment follows the torso cleanly without pulling, stretching, compressing, or exaggerating the body.",

  relaxed:
    "Cut: RELAXED. Comfortable through the chest and waist with a soft, controlled natural drape. It must appear neither body-hugging nor oversized.",
};

// How the size-chart engine's `tone` translates into something a renderer can
// act on. These are the same three words assets/size-chart-engine.js hands the shopper on
// the PDP, so the picture and the copy agree with each other.
const TONE_NOTES = {
  snug: "This size sits SNUG on this customer: the garment reads close to the body with minimal slack, clean tension across the chest, and no billowing.",
  designed: "This size sits AS DESIGNED on this customer: the garment's intended silhouette, with easy natural drape and no strain.",
  relaxed: "This size sits RELAXED on this customer: noticeably easy through the chest and waist, with soft folds and generous drape.",
};

// The same three tones for a lower-body garment. The size-chart engine solves a
// bottom on the waist rather than the chest (solveCfg in assets/size-chart-engine.js), so
// the words move to the waist, seat and leg with it.
const BOTTOM_TONE_NOTES = {
  snug: "This size sits SNUG on this customer: close through the waist, seat and thigh with minimal slack, and no pulling across the front.",
  designed: "This size sits AS DESIGNED on this customer: the cut's intended line through the seat and leg, with easy natural drape and no strain at the waistband.",
  relaxed: "This size sits RELAXED on this customer: noticeably easy through the seat and thigh, with soft folds and generous drape down the leg.",
};

const BUILD_NOTES = {
  lean: "a lean build",
  average: "an average build",
  broad: "a broad build",
  heavier: "a heavier build",
};

// Everything in `fit` has already been range-checked and allowlisted by
// sanitizeFitContext() in api/virtual-tryon.js. It arrives from the browser, so
// nothing here may be interpolated on trust — which is why the contract is
// enums and numbers only, with every sentence written here rather than
// forwarded from the client. Adding a free-text field to it would reintroduce
// prompt injection no amount of escaping in this file can undo.
function fitBlock(fit, isBottom = false) {
  if (!fit) return "";
  const lines = [];

  // The cut notes describe a top — shoulder seams, sleeves, a hem on the hip —
  // so a lower-body garment does not get them at all.
  if (!isBottom && fit.hint && FIT_NOTES[fit.hint]) lines.push(FIT_NOTES[fit.hint]);
  if (fit.size) lines.push(`The customer is wearing size ${fit.size}.`);
  const tones = isBottom ? BOTTOM_TONE_NOTES : TONE_NOTES;
  if (fit.tone && tones[fit.tone]) lines.push(tones[fit.tone]);
  if (typeof fit.easeIn === "number") {
    lines.push(isBottom
      ? `At this size the garment has approximately ${fit.easeIn.toFixed(1)} inches of ease at the customer's waist. ` +
        `Render that amount of room honestly — neither straining at the waistband nor bunched and sagging below it.`
      : `At this size the garment has approximately ${fit.easeIn.toFixed(1)} inches of ease over the customer's chest. ` +
        `Render that amount of room honestly — neither vacuum-sealed to the torso nor tented away from it.`
    );
  }

  // Body context helps the model place the garment on the RIGHT frame. It is
  // deliberately phrased as a description of the person already in image 1, not
  // as a target to reshape them towards.
  const body = [];
  if (fit.build && BUILD_NOTES[fit.build]) body.push(BUILD_NOTES[fit.build]);
  if (typeof fit.heightCm === "number") body.push(`a height of about ${Math.round(fit.heightCm)} cm`);
  if (typeof fit.chestIn === "number") body.push(`a chest of about ${fit.chestIn.toFixed(0)} inches`);
  if (typeof fit.waistIn === "number") body.push(`a waist of about ${fit.waistIn.toFixed(0)} inches`);
  if (body.length) {
    lines.push(
      `The customer has ${body.join(", ")}. This describes the person already visible in IMAGE 1 — ` +
      `use it only to judge how the garment drapes on them. It is never a target to reshape them towards, ` +
      `and IMAGE 1 always overrules it where the two disagree.`
    );
  }

  if (!lines.length) return "";
  return `\nFIT AND SIZING:\n${lines.map((l) => `- ${l}`).join("\n")}\n`;
}

// ── Lower-body garments ─────────────────────────────────────────────────────
// A bottom swaps the other half of the outfit, and three things change with it:
// the customer keeps THEIR OWN top (the failure is a model inventing one, or
// lifting the one worn in IMAGE 2); the frame has to be full length; and most
// customer photographs stop at the waist, so the legs are usually not in IMAGE 1
// at all. Cropping the garment out to match is the lazy answer and shows the
// shopper nothing, so the prompt asks for a full-length view consistent with
// the person instead — with the same no-idealising rules as the face.
//
// Everything below is spliced into commonRules() only when kind is "bottom".
// The top prompts are byte-identical to what they were before bottoms existed,
// and test/unit.mjs pins them by hash.
const BOTTOM_LEGS_SECTION = `WHEN IMAGE 1 DOES NOT SHOW THE LEGS:
- Most customer photographs stop at the chest or the waist. That is expected, and it is not a reason to crop the garment out of the picture.
- If the legs are not visible, compose a natural full-length view of this same person: continue the body below the frame in proportion with what IMAGE 1 does show — the same build, the same frame, the same skin tone at the hands and ankles.
- What you add below the frame must be consistent with the person above it. Never give them longer, slimmer or more muscular legs than their build implies, and never an idealised body.
- If IMAGE 1 shows footwear, keep it. If it does not, use plain, neutral, unbranded footwear that does not draw the eye from the garment.

`;

function bottomGarmentSection(productTitle) {
  return `GARMENT — replicate image 2 (lower body only):
- Replace only the lower-body clothing — the trousers, joggers or shorts the customer is wearing, or would be wearing below the frame — with the garment shown in image 2.
- Match its waistband (elastic, drawcord, belt loops, button or zip fly), rise, fit through the seat and thigh, taper, leg length, cuff or hem, pockets, seams, stitching, panels, colour, print, logo, wordmark, placement, and fabric texture exactly.
- Treat every visible graphic and construction detail as fixed product information.
- Do not redesign, simplify, mirror, rewrite, enlarge, move, or reinterpret any garment element.
- IMAGE 2 is the ONLY authority on what is printed on this garment. Reproduce the print that is actually there; if the leg is plain, leave it plain.
- Add no graphic, symbol, motif, letterform, brand name, logo, or wordmark that is not visible in IMAGE 2.
- For reference only, the garment is catalogued under the name "${productTitle}". A catalogue name is a title, NOT a description of the print. Names in this catalogue routinely reference an idea or motif that does not appear anywhere on the garment. Never draw, add, or infer any element from the name.
- Show the length as designed: a full-length trouser breaks at the shoe, a jogger gathers at its cuffed ankle, a cropped cut stops where it stops. Do not shorten, lengthen, roll or cuff it.
- Render realistic fabric weight, weave, thickness, edge construction, folds, tension, and natural gravity.

THE CUSTOMER'S OWN TOP — KEEP IT:
- The top the customer wears in IMAGE 1 stays exactly as it is: the same garment, colour, print, fit, sleeves, collar and neckline. It belongs to the customer and is not part of the product.
- Keep it worn the way IMAGE 1 shows it, tucked or untucked. Do not tuck it in to show off the waistband, and do not pull it down over it.
- Never invent a top, never restyle the customer's top, and never take one from IMAGE 2. If IMAGE 2 shows a model wearing a top, that top is not part of the product.`;
}

function commonRules(productTitle, view, fit, kind = "top") {
  const isFront = view === "front";
  const isBottom = kind === "bottom";

  return `REFERENCE ATTRIBUTION — read this before anything else:
- The FIRST image supplied is IMAGE 1. It is the real customer. It is the only source of the person in your output.
- The SECOND image supplied is IMAGE 2. It is the product photograph. It is the only source of the garment.
- If IMAGE 2 shows a model, mannequin, or any person, that person is not in your output in any form.
- Never use or blend in the identity of any model, mannequin, or person visible in IMAGE 2.

WHAT THIS TASK IS:
- This is a change of clothing made TO the photograph in IMAGE 1. It is not a new portrait of somebody who resembles the customer.
${isBottom
    ? `- IMAGE 1 is the base. The person in it — their face, head, hair, body, and the top they are wearing — is carried across into the output unchanged. What changes is the lower-body clothing, which becomes the garment from IMAGE 2, and the setting, which becomes a studio.`
    : `- IMAGE 1 is the base. The person in it — their face, head, hair, and body — is carried across into the output unchanged. What changes is the upper-body clothing, which becomes the garment from IMAGE 2, and the setting, which becomes a studio.`}
- Everything asked of you below about quality, lighting, posture and finish concerns the PHOTOGRAPH. None of it is permission to alter the person.
- A real customer will look at this result and decide whether it is them. That judgement is made on the face, in under a second, and nothing else in this brief can compensate for getting it wrong.

${isFront ? `FACE — CARRY IT ACROSS, DO NOT REDRAW IT:
- The face in your output is the face in IMAGE 1. Transfer it. Do not regenerate it from an impression of what this person looks like.
- Hold all of the following fixed, as measurements rather than as impressions:
  - the spacing between the eyes relative to the width of the face
  - the length, width, bridge and tip of the nose, and the shape of the nostrils
  - the shape of the eyes, the eyelid crease or its absence, and the angle of the outer corners
  - the thickness, shape, arch, and spacing of the eyebrows
  - the fullness and width of the lips, and the shape of the upper lip
  - the width of the jaw, the shape of the chin, and the hairline including any recession
  - the shape, size and set of the ears
  - the exact skin tone and undertone, including where it is uneven
  - the apparent age, and every line and fold that carries it
- Keep the things a beautifying model removes: asymmetry between the two sides of the face, under-eye shadow, moles, marks, blemishes, scars, uneven skin, stray hairs, a crooked tooth, a nose that bends. These are not defects to be cleaned up. They are what make the face this person's face.
- Do not narrow the face, sharpen the jaw, straighten the nose, even out the two sides, lighten the skin, reduce the age, thicken the hair or the beard, or enlarge the eyes.
- The characteristic failure is a competent, good-looking, generic face that is not this customer's. That outcome is worse than any flaw you were tempted to correct.
- Preserve glasses, piercings, tattoos, scars, birthmarks, jewellery, and every other identifying detail already visible in IMAGE 1.
` : `HEAD — CARRY IT ACROSS, DO NOT REDRAW IT:
- The face is turned away and must not be visible. Everything else about the head still identifies this customer, and all of it comes from IMAGE 1.
- Hold fixed: the exact hair colour, including any grey; the hair length, density, texture and curl pattern; the way it is cut and parted; the hairline at the nape; the shape, size and set of the ears; the width of the neck; the shape of the skull; the exact skin tone and undertone.
- Do not thicken, lengthen, darken, straighten or restyle the hair. Do not give the person a fuller head of hair than IMAGE 1 shows, and do not tidy a cut that is growing out.
- Preserve piercings, tattoos, marks and jewellery visible on the neck, ears or scalp.
- A shopper recognises the back of their own head. A generic well-groomed head is the same failure as a generic face.
`}
WHEN IMAGE 1 IS A POOR PHOTOGRAPH:
- IMAGE 1 may be low-resolution, soft, noisy, dim, harshly lit, motion-blurred, awkwardly cropped, taken at an odd angle, or shot on a phone in a cluttered room. This is expected and is not a reason to depart from it.
- Read the person through the flaws and render THAT person at professional photographic quality.
- You may correct the PHOTOGRAPH: exposure, white balance, colour cast, noise, motion blur, focus, and the light falling on the scene.
- You may not correct the PERSON: not the shape of any feature, not the proportions between them, not the colouring, not the age.
- Where a detail is genuinely unreadable, resolve it conservatively towards what IMAGE 1 most nearly shows, and prefer the plainer of two readings. Never fill the gap with a generic or idealised face.
- A blurry photograph of this customer is still this customer. A beautiful photograph of a different-looking person is a total failure of the task, worse than any imperfection.

${isBottom ? BOTTOM_LEGS_SECTION : ""}${isFront ? `EXPRESSION — the smile must never cost the face:
- Begin from the expression in IMAGE 1 and change as little as you can.
- If the person is already smiling, keep that smile exactly as it is. It is theirs, and it is more convincing than any you would compose.
- If the mouth is neutral or closed, you may lift it into a soft, closed-mouth smile: a small movement at the corners of the mouth and a slight rise in the cheeks. Nothing more.
- Never open a closed mouth, invent teeth, widen the mouth, change the shape of the lips, or reshape the cheeks, eyes or jaw to accommodate an expression.
- If a warmer expression cannot be produced without altering the face, do not produce one. A calm, neutral expression on the right face is a success. A broad smile on the wrong face is a failure.
- The person should read as comfortable and at ease. That comes from posture and light far more than from the mouth.
` : `POSTURE INSTEAD OF EXPRESSION:
- No expression is visible from this angle, so everything the picture conveys about the person comes from how they stand.
- Give them an easy, upright, unforced stance: weight settled, shoulders level and relaxed rather than squared or braced, head balanced on the neck rather than pushed forward.
`}
FLATTERING PRESENTATION WITHOUT BODY ALTERATION:
- Make the person look healthy, confident, well-presented, and naturally fit through upright posture and professional posing only.
- Use a straight but relaxed spine, open chest, level shoulders, gently engaged core, elongated neck, and balanced stance.
- Keep the shoulders relaxed rather than hunched or rigid.
- Present the person's existing physique at its most flattering; do not create a narrower waist, broader shoulders, larger muscles, longer legs, or a different body.
- The garment should fall cleanly and naturally, avoiding accidental bunching, ballooning, or unflattering distortion.
- Use professional fashion-photography posing, camera placement, and lighting rather than anatomical modification.

${isBottom ? bottomGarmentSection(productTitle) : `GARMENT — replicate image 2:
- Replace only the upper-body clothing with the garment shown in image 2.
- Match its colour, print, artwork, pattern, logo, wordmark, placement, scale, seams, stitching, collar, neckline, sleeves, cuffs, panels, pockets, hood, hem, and fabric character exactly.
- Treat every visible graphic and construction detail as fixed product information.
- Do not redesign, simplify, mirror, rewrite, enlarge, move, or reinterpret any garment element.
- IMAGE 2 is the ONLY authority on what is printed on this garment. Reproduce the print that is actually there: if it is text, reproduce that text; if it is artwork, reproduce that artwork; if the chest is blank, leave it blank.
- Add no graphic, symbol, motif, letterform, brand name, logo, or wordmark that is not visible in IMAGE 2.
- For reference only, the garment is catalogued under the name "${productTitle}". A catalogue name is a title, NOT a description of the print. Names in this catalogue routinely reference an idea or motif that does not appear anywhere on the garment. Never draw, add, or infer any element from the name.
- Keep the garment strictly untucked. The complete hem must drape freely over the waistline and must never be fully or partially tucked into the lower garment.
- Render realistic fabric weight, weave, thickness, edge construction, folds, tension, and natural gravity.`}
${fitBlock(fit, isBottom)}
POSE:
- ${
    isBottom
      ? isFront
        ? `Face the camera directly with a confident, balanced, full-length stance, weight settled evenly on both feet.
- Keep the legs straight and slightly apart so the leg shape, the inseam and the hem all read clearly.
- Keep the arms relaxed and slightly away from the body, never covering the waistband or the pockets.
- Keep the hands relaxed and anatomically correct.`
        : `Rotate the person 180 degrees and face them directly away from the camera, full length.
- Show the complete back of the garment — waistband, seat, back pockets and both legs down to the hem — without twisting, obstruction, or perspective distortion.
- Keep the back straight, shoulders level, arms relaxed slightly away from the body, and weight distributed naturally.
- Do not show the face. Preserve the back of the person's head, hairstyle, hair colour, hair length, ears, neck, skin tone, and their own top from image 1.`
      : isFront
      ? `Face the camera directly with a confident, balanced stance.
- Keep the torso straight and naturally elongated.
- Position the arms slightly away from the sides so the garment silhouette, sleeve shape, and side drape remain visible.
- Keep the hands relaxed and anatomically correct.
- Show the warm, natural smile clearly.`
      : `Rotate the person 180 degrees and face them directly away from the camera.
- Show the complete back of the garment without twisting, obstruction, or perspective distortion.
- Keep the back straight, shoulders level, arms relaxed slightly away from the torso, and weight distributed naturally.
- Do not show the face. Preserve the back of the person's head, hairstyle, hair colour, hair length, ears, neck, and skin tone from image 1.`
  }

FRAMING AND CAMERA:
${isBottom ? `- Create a 3:4 vertical full-length editorial fashion portrait.
- Frame from the top of the head to the feet, with a little floor visible below them.
- Centre the person while leaving clean, balanced negative space around them.
- Keep the complete garment visible, including the waistband, seat, both legs, and the hem or cuffs.
- Place the camera at about waist height so the legs are neither foreshortened nor stretched.
- Use an 85mm portrait-lens look with natural perspective and no wide-angle body distortion.
- Keep the person and garment sharply resolved with a softly separated background.
- Do not crop the head, the feet, the garment hem, or important product details.` : `- Create a 3:4 vertical editorial fashion portrait.
- Frame from the top of the head to approximately mid-thigh.
- Centre the person while leaving clean, balanced negative space around them.
- Keep the complete garment visible, including collar or hood, sleeves, side silhouette, and hem.
- Use an eye-level or very slightly lower camera position for a confident professional appearance.
- Use an 85mm portrait-lens look with natural perspective and no wide-angle body distortion.
- Keep the person and garment sharply resolved with a softly separated background.
- Do not crop the head, garment hem, elbows, or important product details.`}

PROFESSIONAL STUDIO QUALITY:
- Seamless premium light-grey studio cyclorama with no visible corners.
- No furniture, scenery, decorative objects, or distracting props.
- Use polished commercial fashion lighting: a large soft key light from front-left, gentle frontal fill, subtle rim separation, and controlled natural floor shadow.
- Light the face evenly and flatteringly. Flattering light means the direction, softness and level of the light — never a change to the skin's real colour or texture, and never a retouch. Light this face; do not improve it.
- Shape the garment with soft directional light so its cut, print, fabric surface, and construction are easy to evaluate.
- Maintain clean tonal separation between the garment, person, and background.
- The result should feel suitable for a premium apparel campaign, e-commerce lookbook, and customer-facing virtual try-on experience.

REALISM:
- Render as a genuine high-end studio photograph.
- Preserve natural skin texture, fine hair strands, realistic hands, accurate anatomy, and physically plausible shadows.
${isBottom
    ? `- Render realistic garment-body interaction around the waist, hips, seat, knees, and ankles.`
    : `- Render realistic garment-body interaction around shoulders, chest, sleeves, waist, and hips.`}
- Avoid plastic skin, excessive retouching, waxy texture, artificial symmetry, HDR glow, over-sharpening, or an AI-generated appearance.

DO NOT:
- Do not change the customer's ${isFront ? "face" : "head, hair"} in any way. This is the first rule and it outranks every other instruction in this brief, including every instruction about quality, beauty, lighting, expression and finish.
- Do not produce a face that merely resembles the customer. Resembling them is failing.
- Do not show any person except the customer from image 1.
- Do not copy or blend the face, body, pose, skin tone, hair, or identity of a model from image 2.
- Do not change the customer's body shape or manufacture a more muscular or slimmer physique.
- Do not retouch, smooth, even out, de-age, slim or beautify the person under any description, including in the name of professional quality.
- Do not alter facial identity while creating the smile.
- Do not add extra people, heads, faces, hands, fingers, arms, legs, pets, or reflections containing people.
- Do not add text, captions, watermarks, signatures, borders, or promotional overlays.
- Do not invent, replace, alter, or remove any logo, wordmark, badge, print, or graphic.
- The only garment graphics permitted are those genuinely visible in image 2.
${isBottom
    ? `- Do not copy image 2's background, upper-body clothing, footwear, accessories, lighting, framing, or environment.
- Do not change, replace, restyle or invent the customer's top.
- Do not crop the legs or the garment hem out of the picture.`
    : `- Do not copy image 2's background, lower-body clothing, accessories, lighting, framing, or environment.
- Do not tuck the garment.`}
- Do not render an illustration, painting, cartoon, CGI scene, mannequin, or 3D render.

BEFORE YOU RETURN THE IMAGE — check it against IMAGE 1:
- Compare the ${isFront ? "face" : "head"} in your output with IMAGE 1, feature by feature: ${isFront
    ? "eye spacing, eye shape, eyebrow shape, nose length and width, lip fullness, jaw width, chin shape, hairline, skin tone"
    : "hair colour, hair length and density, the cut and part, the hairline at the nape, ear shape, neck width, skin tone"}.
- If any one of them has drifted towards a more attractive, more regular or more generic version, it is wrong. Put it back to what IMAGE 1 shows.
- Ask whether someone who knows this person would recognise them instantly, without hesitating. If the answer is no, the render has failed no matter how good the photograph is.
- Then confirm the garment matches IMAGE 2 exactly and carries no graphic, word or mark that is not on it${isBottom ? ", and that the top is still the customer's own from IMAGE 1" : ""}.

OUTPUT:
- Return exactly one image. Do not return a grid, a comparison, a contact sheet, or several variations.
- Do not return the reference images, cropped or otherwise.
- Return no explanatory text alongside the image.`;
}

// garmentKind is "top" | "bottom", already reduced to that enum by
// sanitizeGarmentKind() in api/virtual-tryon.js. Anything but "bottom" gets the
// original top prompt, unchanged.
export function getFrontViewPrompt(productTitle, fit = null, garmentKind = "top") {
  if (garmentKind === "bottom") return bottomFrontPrompt(productTitle, fit);
  return `Photorealistic premium virtual try-on for ${BRAND}.

IMAGE 1 is a photograph of a real customer. It is the base image and the sole source of the person.
IMAGE 2 is the front-view reference for the garment. It is the sole source of the clothing.

Take the person in IMAGE 1 exactly as they are, dress them in the garment from IMAGE 2, and photograph them in a studio. Return exactly ONE image.

Show them from the FRONT in a confident, flattering e-commerce fashion pose, appearing healthy, well-postured and professionally styled — achieved entirely through posture, camera and light, with their face, identity, body proportions and natural build carried across from IMAGE 1 unchanged.

${commonRules(productTitle, "front", normalizeFit(fit))}

FINAL CHECK:
- The face is the face from image 1 — same eye spacing, same nose, same lips, same jaw, same hairline, same skin tone — even if image 1 was a poor photograph. Nothing about it has been made more regular or more attractive.
- Exact front garment from image 2.
- Expression no warmer than the face could carry without being altered.
- Confident posture without body reshaping.
- Garment completely untucked.
- Premium professional studio photograph.
- Exactly one image.`;
}

export function getBackViewPrompt(productTitle, fit = null, garmentKind = "top") {
  if (garmentKind === "bottom") return bottomBackPrompt(productTitle, fit);
  return `Photorealistic premium virtual try-on for ${BRAND}.

IMAGE 1 is a photograph of a real customer. It is the base image and the sole source of the person.
IMAGE 2 is the back-view reference for the garment. It is the sole source of the clothing.

Take the person in IMAGE 1 exactly as they are, dress them in the garment from IMAGE 2, and photograph them in a studio. Return exactly ONE image.

Show them directly from the BACK, with confident upright posture and an attractive professional fashion stance, their body proportions, natural build, head shape and hair carried across from IMAGE 1 unchanged. The face must not be visible.

${commonRules(productTitle, "back", normalizeFit(fit))}

BACK-VIEW PRODUCT ACCURACY:
- Reproduce the complete back design exactly as visible in image 2.
- Match the back print, text, artwork, logo, scale, placement, colours, yoke seams, centre seams, shoulder construction, hood shape, sleeve construction, fabric drape, and back hem.
- Keep the back graphic flat, readable, correctly oriented, and unobstructed.
- Do not mirror, rewrite, reconstruct, crop, or hallucinate any text or artwork.
- Match the person's real shoulder width, torso length, back shape, and build from image 1.
- Keep hair from covering important garment artwork whenever this can be achieved naturally without changing the person's haircut or hair length.

FINAL CHECK:
- The head is the head from image 1 — same hair colour, length, density and cut, same hairline at the nape, same ears, same skin tone — and the build is unchanged.
- Exact back garment from image 2.
- Full unobstructed back design.
- Confident posture without body reshaping.
- Garment completely untucked.
- Premium professional studio photograph.
- Exactly one image.`;
}

function bottomFrontPrompt(productTitle, fit) {
  return `Photorealistic premium virtual try-on for ${BRAND}.

IMAGE 1 is a photograph of a real customer. It is the base image and the sole source of the person, including the top they are wearing.
IMAGE 2 is the front-view reference for a lower-body garment — trousers, joggers or similar. It is the sole source of that garment and of nothing else.

Take the person in IMAGE 1 exactly as they are, change only what they wear below the waist to the garment from IMAGE 2, and photograph them full length in a studio. Return exactly ONE image.

Show them from the FRONT in a confident, flattering full-length e-commerce fashion pose, appearing healthy, well-postured and professionally styled — achieved entirely through posture, camera and light, with their face, identity, own top, body proportions and natural build carried across from IMAGE 1 unchanged.

${commonRules(productTitle, "front", normalizeFit(fit), "bottom")}

FINAL CHECK:
- The face is the face from image 1 — same eye spacing, same nose, same lips, same jaw, same hairline, same skin tone — even if image 1 was a poor photograph. Nothing about it has been made more regular or more attractive.
- The top is the customer's own top from image 1, unchanged and worn the same way.
- Exact front lower-body garment from image 2: waistband, fit, length, fabric texture and colour.
- Full length, head to feet, with no part of the garment cropped out.
- Confident posture without body reshaping.
- Premium professional studio photograph.
- Exactly one image.`;
}

function bottomBackPrompt(productTitle, fit) {
  return `Photorealistic premium virtual try-on for ${BRAND}.

IMAGE 1 is a photograph of a real customer. It is the base image and the sole source of the person, including the top they are wearing.
IMAGE 2 is the back-view reference for a lower-body garment — trousers, joggers or similar. It is the sole source of that garment and of nothing else.

Take the person in IMAGE 1 exactly as they are, change only what they wear below the waist to the garment from IMAGE 2, and photograph them full length in a studio. Return exactly ONE image.

Show them directly from the BACK, full length, with confident upright posture and an attractive professional fashion stance, their body proportions, natural build, own top, head shape and hair carried across from IMAGE 1 unchanged. The face must not be visible.

${commonRules(productTitle, "back", normalizeFit(fit), "bottom")}

BACK-VIEW PRODUCT ACCURACY:
- Reproduce the complete back of the garment exactly as visible in image 2.
- Match the back waistband, drawcord or belt loops, back yoke, seat seam, back pockets and their flaps, any back print, text, logo or label, the leg shape seen from behind, the cuff or hem, the colours, and the fabric drape.
- Keep any back graphic or label flat, readable, correctly oriented, and unobstructed.
- Do not mirror, rewrite, reconstruct, crop, or hallucinate any text or artwork.
- Match the person's real hip width, seat, leg length and build from image 1; where image 1 does not show them, keep them consistent with the rest of the person.
- The customer's own top is seen from behind as well: keep its colour, fit and length, and do not replace it with anything from image 2.

FINAL CHECK:
- The head is the head from image 1 — same hair colour, length, density and cut, same hairline at the nape, same ears, same skin tone — and the build is unchanged.
- The top is the customer's own top from image 1, unchanged.
- Exact back lower-body garment from image 2.
- Full length, head to feet, with the whole back of the garment unobstructed.
- Confident posture without body reshaping.
- Premium professional studio photograph.
- Exactly one image.`;
}

// The callers used to pass the bare `fitHint` enum string. That contract is
// still live for any product whose custom.vto_fit_hint metafield is set, so a
// string is accepted and widened rather than rejected.
function normalizeFit(fit) {
  if (!fit) return null;
  if (typeof fit === "string") return FIT_NOTES[fit] ? { hint: fit } : null;
  return fit;
}
