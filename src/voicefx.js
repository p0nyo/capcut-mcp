// Voice effects (CC-103): the pure parts. A voice effect is an entry in materials.audio_effects that one audio clip, or one video clip with
// sound, lists in extra_material_refs.
//
// Evidence (73 real timelines, read-only): they hold ONE voice effect (copied over 4 files), on an audio clip: type "audio_effect",
// category_name "Voice filters", listed after the speed and placeholder and before the beats, sliders in audio_adjust_params
// [{ name, value, default_value, parameterIndex, portIndex, min_value, max_value }] with value 0..1. It has no effect_id and no adjust_params.
// The same slider list is in the downloaded asset's extra.json (setting.audio_effect_parameters_change: sliderName, minValue,
// defaultValue, maxValue, parameterIndex, portIndex). resource_id is the catalogue id and path is the downloaded folder.
// UNVERIFIED: that CapCut's slider 0..100 runs linearly over min..max; anything on a video clip; effects with several sliders; what
// constant_material_id means (a fresh id that nothing else names, as in the sample); sub_type, third_resource_id and the category of
// other effects; that a clip holds only one voice effect.
//
// Voices that clone or imitate a speaker (AI voice conversion, speech to song, user-made voices) are refused: see cloneReason.
import crypto from 'crypto';

const num = (v, fallback) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
const round = (v, d) => Math.round(v * 10 ** d) / 10 ** d;
const SPEECH_KEY = /^change_voice_param_/;

// Why this audio_effects material is refused, or null.
export function cloneReason(m) {
  if (m?.is_vc_clone_tone === true) return 'it is a cloned voice';
  if (typeof m?.vc_type === 'string' && m.vc_type && m.vc_type !== 'none') return 'it is an AI voice conversion';
  if (typeof m?.speaker_id === 'string' && m.speaker_id) return 'it takes on the voice of a speaker';
  if (m?.is_ugc === true) return 'it is a user-made voice';
  return null;
}

// slider definitions of a downloaded asset (extra.json) in the shape a material stores, at their defaults
export function paramDefs(list) {
  return (Array.isArray(list) ? list : []).filter(p => p && typeof p.sliderName === 'string' && p.sliderName).map(p => {
    const min = num(p.minValue, 0), max = num(p.maxValue, 1), def = num(p.defaultValue, max);
    return { value: def, default_value: def, parameterIndex: num(p.parameterIndex, 0), portIndex: num(p.portIndex, 0), name: p.sliderName, min_value: min, max_value: max };
  });
}
export const atDefaults = list => (Array.isArray(list) ? list : []).filter(p => p && typeof p.name === 'string').map(p => ({ ...p, value: num(p.default_value, p.value) }));

const span = p => ({ min: num(p.min_value, 0), max: num(p.max_value, 1) });
const toStored = (ui, p) => { const { min, max } = span(p); return round(min + (max - min) * ui / 100, 6); };
const fromStored = p => { const { min, max } = span(p); return typeof p.value === 'number' && max > min ? round((p.value - min) / (max - min) * 100, 2) : null; };
const shortName = n => n.replace(SPEECH_KEY, '');
const isStrength = n => ['strength', 'intensity'].includes(shortName(n).toLowerCase());

// { strength?, params? } for reading: every slider on the 0..100 scale; strength when the effect has one
export function showParams(list) {
  const ok = (Array.isArray(list) ? list : []).filter(p => p && typeof p.name === 'string');
  const params = Object.fromEntries(ok.map(p => [shortName(p.name), fromStored(p)]));
  const main = ok.find(p => isStrength(p.name)) ?? (ok.length === 1 ? ok[0] : null);
  return { ...(main && { strength: fromStored(main) }), ...(ok.length && { params }) };
}

// a copy of `list` with strength and params (both 0..100) written into it; refuses unknown names and out-of-range values
export function withSettings(list, { strength, params } = {}, label = 'this voice effect') {
  const out = (Array.isArray(list) ? list : []).map(p => ({ ...p })), done = new Set();
  const names = [...new Set(out.map(p => shortName(String(p.name))))];
  const have = names.length ? `its sliders: ${names.join(', ')}` : 'it has no sliders';
  const set = (hits, ui, what) => {
    if (typeof ui !== 'number' || !(ui >= 0 && ui <= 100)) throw new Error(`${what} must be a number from 0 to 100`);
    for (const p of hits) {
      if (done.has(p)) throw new Error(`${what} is given twice (as strength and in params)`);
      const { min, max } = span(p);
      if (!(max > min)) throw new Error(`the range of ${what} in ${label} is not usable`);
      p.value = toStored(ui, p); done.add(p);
    }
  };
  if (strength !== undefined && strength !== null) {
    let hits = out.filter(p => isStrength(String(p.name)));
    if (!hits.length && names.length === 1) hits = out;
    if (!hits.length) throw new Error(`${label} has no strength slider; ${have}${names.length ? ' (use params)' : ''}`);
    set(hits, strength, 'strength');
  }
  for (const [k, v] of Object.entries(params || {})) {
    const q = shortName(k.toLowerCase()), hits = out.filter(p => shortName(String(p.name)).toLowerCase() === q);
    if (!hits.length) throw new Error(`${label} has no slider "${k}"; ${have}`);
    set(hits, v, k);
  }
  return out;
}

// A new material. `asset` is { resourceId, name, path, params, template? }; template is a voice effect material of the project,
// copied as written apart from its ids and slider values.
export function buildVoiceMaterial(asset, params) {
  const constant_material_id = crypto.randomUUID().toUpperCase();
  if (asset.template) return { ...structuredClone(asset.template), constant_material_id, audio_adjust_params: params };
  return { id: '', constant_material_id, type: 'audio_effect', name: asset.name, path: asset.path, production_path: '', sub_type: 1, time_range: { start: 0, duration: 0 }, speaker_id: '',
    resource_id: asset.resourceId, third_resource_id: '0', source_platform: 1, category_id: 'sound_effect', category_name: 'Voice filters', audio_adjust_params: params,
    is_vc_clone_tone: false, vc_type: 'none', is_ugc: false };
}
