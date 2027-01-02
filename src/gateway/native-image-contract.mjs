/** Single-source request normalization, model/quality/size aliases, and advisory parameter
 * validation for native Gemini App (Nano Banana) image generation & editing.
 */
import {
  decodeImageBytes,
  decodeImageDataUrl,
  MAX_TOTAL_IMAGE_BYTES,
} from '../image-input.mjs';
import { PROMPT_MAX_BYTES, canonicalModel } from '../openai-contract.mjs';
import { fault } from './oauth-client-defaults.mjs';
import { autoMediaModel } from './native-media-turn.mjs';

export const MAX_IMAGE_GEN_PROMPT_BYTES = 32 * 1024;
export const MAX_IMAGE_GEN_REFERENCE_IMAGES = 10;
export const MAX_GENERATED_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_HTTP_MCP_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_IMAGE_GEN_TIMEOUT_MS = 180_000;
export const DEFAULT_GENERATED_IMAGE_DOWNLOAD_TIMEOUT_MS = 30_000;

export const IMAGE_GEN_ASPECT_RATIOS = Object.freeze([
  '1:1',
  '16:9',
  '9:16',
  '4:3',
  '3:4',
  '3:2',
  '2:3',
  '4:5',
  '5:4',
  '21:9',
]);

export const OPENAI_IMAGE_SIZE_TO_ASPECT = Object.freeze({
  '256x256': '1:1',
  '512x512': '1:1',
  '1024x1024': '1:1',
  '1536x1024': '3:2',
  '1024x1536': '2:3',
  '1792x1024': '16:9',
  '1024x1792': '9:16',
  auto: null,
});

const IMAGE_GEN_QUALITY_ALIASES = Object.freeze({
  auto: 'auto',
  high: 'high',
  hd: 'high',
  medium: 'standard',
  low: 'standard',
  standard: 'standard',
});
export const IMAGE_GEN_QUALITY_INPUTS = Object.freeze(Object.keys(IMAGE_GEN_QUALITY_ALIASES));

function isPlainObject(value) {
  return Boolean(
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)),
  );
}

function reject(code, message, status = 400, extra = null) {
  const err = fault(code, status);
  err.publicMessage = message;
  if (extra && typeof extra === 'object') Object.assign(err, extra);
  throw err;
}

export function normalizeImageQuality(raw, { allowNull = true } = {}) {
  if (raw === undefined) return 'auto';
  if (raw === null) {
    if (allowNull) return 'auto';
    reject('INVALID_IMAGE_QUALITY', `Unsupported \`quality\`. Supported: ${IMAGE_GEN_QUALITY_INPUTS.join(', ')}.`, 400, { param: 'quality' });
  }
  if (typeof raw !== 'string') {
    reject('INVALID_IMAGE_QUALITY', `Unsupported \`quality\`. Supported: ${IMAGE_GEN_QUALITY_INPUTS.join(', ')}.`, 400, { param: 'quality' });
  }
  const key = raw.trim().toLowerCase();
  if (!key || !Object.hasOwn(IMAGE_GEN_QUALITY_ALIASES, key)) {
    reject('INVALID_IMAGE_QUALITY', `Unsupported \`quality\`. Supported: ${IMAGE_GEN_QUALITY_INPUTS.join(', ')}.`, 400, { param: 'quality' });
  }
  return IMAGE_GEN_QUALITY_ALIASES[key];
}

export function resolveImageQualityRouting(quality = 'auto') {
  if (quality === 'high') {
    return {
      requireConfirmedHighResImageTier: true,
      preferTierOrder: 'high_first',
      routingLabel: 'confirmed_high_res',
    };
  }
  if (quality === 'standard') {
    return {
      requireConfirmedHighResImageTier: false,
      preferTierOrder: 'standard_first',
      routingLabel: 'standard_first',
    };
  }
  return {
    requireConfirmedHighResImageTier: false,
    preferTierOrder: 'high_first',
    routingLabel: 'high_first',
  };
}

export const IMAGE_GEN_MODEL_SPECS = Object.freeze({
  'nano-banana': autoMediaModel('nano-banana', 'gemini-helium'),
  'nano-banana-3': autoMediaModel('nano-banana-3', 'gemini-helium'),
  'gemini-helium': autoMediaModel('gemini-helium', 'gemini-helium'),
  'gemini-neon': autoMediaModel('gemini-neon', 'gemini-neon'),
  'gemini-auto': autoMediaModel('gemini-auto', 'gemini-auto'),
});

export const SUPPORTED_IMAGE_GEN_MODELS = Object.freeze(Object.keys(IMAGE_GEN_MODEL_SPECS));

export const OPENAI_IMAGE_MODEL_ALIASES = Object.freeze({
  'gpt-image-1': 'nano-banana',
  'gpt-image-1.5': 'nano-banana',
  'gpt-image-1-mini': 'nano-banana',
  'chatgpt-image-latest': 'nano-banana',
  'dall-e-3': 'nano-banana',
  'dall-e-2': 'nano-banana',
});

export function resolveImageGenModelSpec(rawModel = 'nano-banana', { allowAutoModel = false } = {}) {
  const supported = allowAutoModel
    ? SUPPORTED_IMAGE_GEN_MODELS
    : SUPPORTED_IMAGE_GEN_MODELS.filter((id) => id !== 'gemini-auto');
  if (typeof rawModel !== 'string' || !rawModel.trim()) {
    reject('UNSUPPORTED_MODEL', `Unsupported image generation model. Supported: ${supported.join(', ')}`, 400, { param: 'model' });
  }
  const normalizedRaw = rawModel.trim().toLowerCase();
  const key = Object.hasOwn(OPENAI_IMAGE_MODEL_ALIASES, normalizedRaw)
    ? OPENAI_IMAGE_MODEL_ALIASES[normalizedRaw]
    : canonicalModel(normalizedRaw);
  if (!Object.hasOwn(IMAGE_GEN_MODEL_SPECS, key) || (key === 'gemini-auto' && !allowAutoModel)) {
    reject('UNSUPPORTED_MODEL', `Unsupported image generation model "${rawModel}". Supported: ${supported.join(', ')}`, 400, { param: 'model' });
  }
  return IMAGE_GEN_MODEL_SPECS[key];
}

export function normalizeReferenceImages(rawImages, maxReferenceImages, { mediaLabel = 'image editing' } = {}) {
  if (rawImages === undefined || rawImages === null) return [];
  if (!Array.isArray(rawImages)) {
    reject('INVALID_IMAGE_INPUT', '`images` must be an array of reference images.', 400, { param: 'images' });
  }
  if (rawImages.length > maxReferenceImages) {
    reject('IMAGE_COUNT_EXCEEDED', `At most ${maxReferenceImages} reference images are supported for ${mediaLabel}.`, 413, { param: 'images' });
  }
  let totalBytes = 0;
  const decoded = [];
  for (const item of rawImages) {
    let img;
    if (typeof item === 'string') {
      img = decodeImageDataUrl(item.trim());
    } else if (isPlainObject(item) && Buffer.isBuffer(item.data) && typeof item.mimeType === 'string') {
      img = decodeImageBytes(item.data, item.mimeType);
    } else if (isPlainObject(item) && typeof item.url === 'string') {
      img = decodeImageDataUrl(item.url.trim());
    } else {
      reject('INVALID_IMAGE_INPUT', 'Each reference image must be a data:image/... URL or decoded image buffer.', 400, { param: 'images' });
    }
    totalBytes += img.data.length;
    if (totalBytes > MAX_TOTAL_IMAGE_BYTES) {
      reject('IMAGES_TOO_LARGE', 'Total reference image bytes exceed the request limit.', 413, { param: 'images' });
    }
    decoded.push({ data: img.data, mimeType: img.mimeType, width: img.width, height: img.height });
  }
  return decoded;
}

export function buildImageGenerationPrompt(prompt, { aspectRatio = null, hasReferenceImages = false } = {}) {
  const lead = hasReferenceImages
    ? 'Generate a new edited image based on the attached reference image(s) and this instruction:'
    : 'Generate an image matching this description:';
  const ratioLine = aspectRatio ? `\n\nAspect ratio: ${aspectRatio}.` : '';
  return `${lead}\n\n${prompt}${ratioLine}`;
}

const ALLOWED_IMAGE_REQUEST_FIELDS = new Set([
  'prompt',
  'model',
  'n',
  'size',
  'aspect_ratio',
  'quality',
  'response_format',
  'images',
  'background',
  'mask',
  'moderation',
  'input_fidelity',
  'stream',
  'user',
]);
const VALID_IMAGE_BACKGROUNDS = new Set(['auto', 'opaque']);
const VALID_IMAGE_INPUT_FIDELITY = new Set(['low', 'high']);

export function validateOpenAiImageAdvisoryOptions(fields, { fromMultipart = false } = {}) {
  const ignoredParameters = [];
  if (fields.mask !== undefined && fields.mask !== null && fields.mask !== '') {
    reject(
      'UNSUPPORTED_IMAGE_MASK',
      'Pixel `mask` inpainting is not supported; describe the region to edit in `prompt` instead.',
      400,
      { param: 'mask' },
    );
  }
  if (fields.background !== undefined && fields.background !== null && fields.background !== '') {
    if (typeof fields.background !== 'string') {
      reject('INVALID_IMAGE_BACKGROUND', '`background` must be "auto" or "opaque".', 400, { param: 'background' });
    }
    const bg = fields.background.trim().toLowerCase();
    if (bg === 'transparent') {
      reject(
        'UNSUPPORTED_IMAGE_BACKGROUND',
        '`background: "transparent"` is not supported by upstream Gemini image generation.',
        400,
        { param: 'background' },
      );
    }
    if (!VALID_IMAGE_BACKGROUNDS.has(bg)) {
      reject('INVALID_IMAGE_BACKGROUND', 'Unsupported `background`; supported values are "auto" and "opaque".', 400, { param: 'background' });
    }
  }
  if (fields.moderation !== undefined && fields.moderation !== null && fields.moderation !== '') {
    if (typeof fields.moderation !== 'string' || fields.moderation.trim().toLowerCase() !== 'auto') {
      reject('UNSUPPORTED_PARAMETER', 'Only `moderation: "auto"` is supported.', 400, { param: 'moderation' });
    }
  }
  if (fields.input_fidelity !== undefined && fields.input_fidelity !== null && fields.input_fidelity !== '') {
    if (typeof fields.input_fidelity !== 'string' || !VALID_IMAGE_INPUT_FIDELITY.has(fields.input_fidelity.trim().toLowerCase())) {
      reject('UNSUPPORTED_PARAMETER', 'Unsupported `input_fidelity`; expected "low" or "high".', 400, { param: 'input_fidelity' });
    }
    ignoredParameters.push('input_fidelity');
  }
  if (fields.stream !== undefined && fields.stream !== null && fields.stream !== '') {
    const streamBool = fromMultipart && typeof fields.stream === 'string'
      ? fields.stream.trim().toLowerCase() === 'false'
        ? false
        : null
      : fields.stream === false
        ? false
        : null;
    if (streamBool !== false) {
      reject('UNSUPPORTED_PARAMETER', 'Streaming partial images (`stream: true`) is not supported.', 400, { param: 'stream' });
    }
  }
  if (fields.user !== undefined && fields.user !== null) {
    if (typeof fields.user !== 'string' || !fields.user.isWellFormed() || Buffer.byteLength(fields.user, 'utf8') > 256) {
      reject('INVALID_USER', '`user` must be a valid UTF-8 string of at most 256 bytes.', 400, { param: 'user' });
    }
  }
  return ignoredParameters;
}

export function normalizeImageGenerationRequest(
  body,
  {
    maxReferenceImages = MAX_IMAGE_GEN_REFERENCE_IMAGES,
    maxPromptBytes = MAX_IMAGE_GEN_PROMPT_BYTES,
    defaultModel = 'nano-banana',
    allowAutoModel = false,
    allowNullQuality = true,
  } = {},
) {
  if (!isPlainObject(body)) {
    reject('INVALID_REQUEST_BODY', 'Request body must be a JSON object.');
  }
  for (const key of Object.keys(body)) {
    if (!ALLOWED_IMAGE_REQUEST_FIELDS.has(key)) {
      reject('UNSUPPORTED_PARAMETER', `Unsupported parameter "${key}".`, 400, { param: key });
    }
  }
  const ignoredParameters = validateOpenAiImageAdvisoryOptions(body, { fromMultipart: false });
  const effectivePromptLimit =
    Number.isSafeInteger(maxPromptBytes) && maxPromptBytes > 0
      ? Math.min(maxPromptBytes, MAX_IMAGE_GEN_PROMPT_BYTES)
      : MAX_IMAGE_GEN_PROMPT_BYTES;
  const rawPrompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
  if (!rawPrompt) {
    reject('INVALID_PROMPT', '`prompt` must be a non-empty string.', 400, { param: 'prompt' });
  }
  if (!rawPrompt.isWellFormed() || Buffer.byteLength(rawPrompt, 'utf8') > effectivePromptLimit) {
    reject('PROMPT_TOO_LARGE', `\`prompt\` must be valid UTF-8 and at most ${effectivePromptLimit} bytes.`, 413, { param: 'prompt' });
  }

  const modelSpec = resolveImageGenModelSpec(body.model === undefined ? defaultModel : body.model, { allowAutoModel });

  if (body.n !== undefined && body.n !== null) {
    if (typeof body.n !== 'number' || !Number.isInteger(body.n) || body.n !== 1) {
      reject('UNSUPPORTED_IMAGE_COUNT', 'Only `n: 1` is supported per image generation request.', 400, { param: 'n' });
    }
  }

  const responseFormat = body.response_format === undefined || body.response_format === null
    ? 'b64_json'
    : body.response_format;
  if (typeof responseFormat !== 'string') {
    reject('INVALID_RESPONSE_FORMAT', '`response_format` must be "b64_json".', 400, { param: 'response_format' });
  }
  if (responseFormat === 'url') {
    reject(
      'UNSUPPORTED_RESPONSE_FORMAT',
      'Only `response_format: "b64_json"` is supported because upstream Google image URLs require OAuth authentication and expire.',
      400,
      { param: 'response_format' },
    );
  }
  if (responseFormat !== 'b64_json') {
    reject('INVALID_RESPONSE_FORMAT', 'Unsupported `response_format`; expected "b64_json".', 400, { param: 'response_format' });
  }

  let sizeAspect = null;
  if (body.size !== undefined && body.size !== null && body.size !== '') {
    if (typeof body.size !== 'string' || !Object.hasOwn(OPENAI_IMAGE_SIZE_TO_ASPECT, body.size.trim().toLowerCase())) {
      reject(
        'INVALID_IMAGE_SIZE',
        `Unsupported \`size\`. Supported: ${Object.keys(OPENAI_IMAGE_SIZE_TO_ASPECT).join(', ')} (or use \`aspect_ratio\`).`,
        400,
        { param: 'size' },
      );
    }
    sizeAspect = OPENAI_IMAGE_SIZE_TO_ASPECT[body.size.trim().toLowerCase()];
  }

  let explicitAspect = null;
  if (body.aspect_ratio !== undefined && body.aspect_ratio !== null && body.aspect_ratio !== '') {
    if (typeof body.aspect_ratio !== 'string' || !IMAGE_GEN_ASPECT_RATIOS.includes(body.aspect_ratio.trim())) {
      reject(
        'INVALID_ASPECT_RATIO',
        `Unsupported \`aspect_ratio\`. Supported: ${IMAGE_GEN_ASPECT_RATIOS.join(', ')}.`,
        400,
        { param: 'aspect_ratio' },
      );
    }
    explicitAspect = body.aspect_ratio.trim();
  }

  if (sizeAspect && explicitAspect && sizeAspect !== explicitAspect) {
    reject('CONFLICTING_ASPECT_RATIO', `\`size\` (${body.size}) conflicts with \`aspect_ratio\` (${explicitAspect}).`, 400, { param: 'aspect_ratio' });
  }

  const quality = normalizeImageQuality(body.quality, { allowNull: allowNullQuality });

  const aspectRatio = explicitAspect || sizeAspect || null;
  const referenceImages = normalizeReferenceImages(body.images, maxReferenceImages);
  const effectivePrompt = buildImageGenerationPrompt(rawPrompt, {
    aspectRatio,
    hasReferenceImages: referenceImages.length > 0,
  });
  if (Buffer.byteLength(effectivePrompt, 'utf8') > PROMPT_MAX_BYTES) {
    reject('PROMPT_TOO_LARGE', 'Encoded image generation prompt exceeds native wire input budget.', 413, { param: 'prompt' });
  }

  return {
    prompt: rawPrompt,
    effectivePrompt,
    model: modelSpec.id,
    modelSpec,
    aspectRatio,
    quality,
    n: 1,
    responseFormat: 'b64_json',
    images: referenceImages,
    ...(ignoredParameters.length ? { ignoredParameters } : {}),
  };
}
