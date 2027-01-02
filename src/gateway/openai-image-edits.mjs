/** Zero-dependency OpenAI `POST /v1/images/edits` parser & normalizer.
 * Pre-scans raw `multipart/form-data` boundaries for part-count, header, and per-part byte caps
 * before invoking Node 22's built-in WHATWG `Response.prototype.formData()`, then delegates
 * validation & prompt assembly to the single-source `normalizeImageGenerationRequest` pipeline.
 */
import {
  MAX_IMAGE_BYTES,
  MAX_TOTAL_IMAGE_BYTES,
  SUPPORTED_IMAGE_MIMES,
} from '../image-input.mjs';
import { fault } from './oauth-client-defaults.mjs';
import {
  MAX_IMAGE_GEN_PROMPT_BYTES,
  MAX_IMAGE_GEN_REFERENCE_IMAGES,
  normalizeImageGenerationRequest,
  validateOpenAiImageAdvisoryOptions,
} from './native-image-generation.mjs';
import { readJson, readRawBody } from './http-utils.mjs';

const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const CRLF_CRLF = Buffer.from('\r\n\r\n');
const SUPPORTED_MIME_SET = new Set(SUPPORTED_IMAGE_MIMES);
const MAX_PART_HEADER_BYTES = 4096;
const MAX_SCALAR_PART_BYTES = Math.max(MAX_IMAGE_GEN_PROMPT_BYTES + 1024, 65536);

const ALLOWED_MULTIPART_FIELDS = new Set([
  'image',
  'image[]',
  'prompt',
  'model',
  'n',
  'size',
  'aspect_ratio',
  'quality',
  'response_format',
  'background',
  'mask',
  'moderation',
  'input_fidelity',
  'stream',
  'user',
]);

const ALLOWED_JSON_FIELDS = new Set([
  'image',
  'images',
  'prompt',
  'model',
  'n',
  'size',
  'aspect_ratio',
  'quality',
  'response_format',
  'background',
  'mask',
  'moderation',
  'input_fidelity',
  'stream',
  'user',
]);

function isPlainObject(value) {
  return Boolean(
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)),
  );
}

function rejectEdit(code, publicMessage, status = 400, param = null) {
  const err = fault(code, status, param);
  err.publicMessage = publicMessage;
  throw err;
}

export function sniffImageMimeFromBytes(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 6) return null;
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_MAGIC)) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (
    bytes.length >= 12 &&
    bytes.toString('latin1', 0, 4) === 'RIFF' &&
    bytes.toString('latin1', 8, 12) === 'WEBP'
  ) {
    return 'image/webp';
  }
  const gifHead = bytes.toString('latin1', 0, 6);
  if (gifHead === 'GIF87a' || gifHead === 'GIF89a') return 'image/gif';
  return null;
}

function extractMultipartBoundary(contentType) {
  const match = /;\s*boundary=(?:"([^"\r\n]{1,70})"|([^\s;,"]{1,70}))/i.exec(contentType);
  const boundary = match ? (match[1] ?? match[2]) : null;
  if (!boundary) {
    rejectEdit('INVALID_MULTIPART_FORM', 'Missing or invalid `multipart/form-data` boundary.');
  }
  return boundary;
}

export function preScanMultipartBounds(
  rawBytes,
  contentType,
  { maxReferenceImages = MAX_IMAGE_GEN_REFERENCE_IMAGES } = {},
) {
  const boundary = extractMultipartBoundary(contentType);
  const delim = Buffer.from(`--${boundary}`);
  const maxTotalParts = maxReferenceImages + 16;

  const positions = [];
  let searchFrom = 0;
  while (searchFrom <= rawBytes.length - delim.length) {
    const idx = rawBytes.indexOf(delim, searchFrom);
    if (idx === -1) break;
    if (idx === 0 || (idx >= 2 && rawBytes[idx - 2] === 0x0d && rawBytes[idx - 1] === 0x0a)) {
      positions.push(idx);
      // Total boundary markers include the closing `--boundary--`, so `maxTotalParts + 1`
      if (positions.length > maxTotalParts + 1) {
        rejectEdit(
          'REQUEST_TOO_LARGE',
          `Multipart request exceeds the maximum allowed part count (${maxTotalParts}).`,
          413,
          'image',
        );
      }
    }
    searchFrom = idx + delim.length;
  }

  if (positions.length < 2) {
    rejectEdit('INVALID_MULTIPART_FORM', 'Malformed `multipart/form-data` payload.');
  }

  let imageLikeParts = 0;
  for (let i = 0; i < positions.length - 1; i++) {
    const afterDelim = positions[i] + delim.length;
    if (rawBytes[afterDelim] === 0x2d && rawBytes[afterDelim + 1] === 0x2d) break;
    const headerStart =
      rawBytes[afterDelim] === 0x0d && rawBytes[afterDelim + 1] === 0x0a
        ? afterDelim + 2
        : afterDelim;
    const nextBoundaryPos = positions[i + 1];
    const headerEnd = rawBytes.indexOf(CRLF_CRLF, headerStart);
    if (headerEnd === -1 || headerEnd >= nextBoundaryPos) {
      rejectEdit('INVALID_MULTIPART_FORM', 'Malformed multipart part headers.');
    }
    if (headerEnd - headerStart > MAX_PART_HEADER_BYTES) {
      rejectEdit('REQUEST_TOO_LARGE', 'Multipart part headers exceed 4 KiB limit.', 413);
    }
    const headerAscii = rawBytes.toString('latin1', headerStart, headerEnd);
    if (/\bname\s*=\s*"?mask"?/i.test(headerAscii)) {
      rejectEdit(
        'UNSUPPORTED_IMAGE_MASK',
        'Pixel `mask` inpainting is not supported; describe the region to edit in `prompt` instead.',
        400,
        'mask',
      );
    }
    const isImageField = /\bname\s*=\s*"?image(?:\[\])?"?(?:;|\s|$)/i.test(headerAscii);
    const hasFilename = /\bfilename\s*=/i.test(headerAscii);
    const bodyStart = headerEnd + 4;
    const bodyEnd = Math.max(bodyStart, nextBoundaryPos - 2);
    const partBodyBytes = bodyEnd - bodyStart;

    if (isImageField) {
      imageLikeParts++;
      if (imageLikeParts > maxReferenceImages) {
        rejectEdit(
          'IMAGE_COUNT_EXCEEDED',
          `At most ${maxReferenceImages} reference images are supported for image editing.`,
          413,
          'image',
        );
      }
      if (partBodyBytes > (hasFilename ? MAX_IMAGE_BYTES : MAX_IMAGE_BYTES * 2)) {
        rejectEdit('IMAGE_TOO_LARGE', `Each reference image must be at most ${MAX_IMAGE_BYTES} bytes.`, 413, 'image');
      }
    } else if (hasFilename) {
      const nameMatch = /\bname\s*=\s*(?:"([^"]{1,64})"|([^\s;"]{1,64}))/i.exec(headerAscii);
      const badField = nameMatch ? (nameMatch[1] ?? nameMatch[2]) : null;
      if (badField && !ALLOWED_MULTIPART_FIELDS.has(badField)) {
        rejectEdit('UNSUPPORTED_PARAMETER', `Unsupported multipart field "${badField}".`, 400, badField);
      }
      rejectEdit('INVALID_REQUEST_BODY', `Multipart field "${badField || 'field'}" must be a text field, not a file.`, 400, badField);
    } else if (partBodyBytes > MAX_SCALAR_PART_BYTES) {
      rejectEdit('PROMPT_TOO_LARGE', 'Multipart text field exceeds maximum byte budget.', 413, 'prompt');
    }
  }
}

function normalizeJsonImageEntry(item) {
  if (typeof item === 'string') return item;
  if (isPlainObject(item)) {
    if (Buffer.isBuffer(item.data) && typeof item.mimeType === 'string') return item;
    if (typeof item.url === 'string') return item;
    if (typeof item.image_url === 'string') return { url: item.image_url };
    if (isPlainObject(item.image_url) && typeof item.image_url.url === 'string') return { url: item.image_url.url };
  }
  return item;
}

export function normalizeOpenAiImageEditBody(
  body,
  {
    maxReferenceImages = MAX_IMAGE_GEN_REFERENCE_IMAGES,
    maxPromptBytes = MAX_IMAGE_GEN_PROMPT_BYTES,
    defaultModel = 'nano-banana',
    allowAutoModel = false,
  } = {},
) {
  if (!isPlainObject(body)) {
    rejectEdit('INVALID_REQUEST_BODY', 'Request body must be a JSON object or multipart/form-data.');
  }
  for (const key of Object.keys(body)) {
    if (!ALLOWED_JSON_FIELDS.has(key)) {
      rejectEdit('UNSUPPORTED_PARAMETER', `Unsupported parameter "${key}".`, 400, key);
    }
  }
  if (body.image !== undefined && body.images !== undefined) {
    rejectEdit('INVALID_IMAGE_INPUT', 'Provide either `image` or `images`, not both.', 400, 'images');
  }
  validateOpenAiImageAdvisoryOptions(body, { fromMultipart: false });

  let rawImages;
  if (body.images !== undefined && body.images !== null) {
    if (!Array.isArray(body.images)) {
      rejectEdit('INVALID_IMAGE_INPUT', '`images` must be an array of reference images.', 400, 'images');
    }
    rawImages = body.images.map(normalizeJsonImageEntry);
  } else if (body.image !== undefined && body.image !== null) {
    rawImages = Array.isArray(body.image)
      ? body.image.map(normalizeJsonImageEntry)
      : [normalizeJsonImageEntry(body.image)];
  } else {
    rawImages = [];
  }

  if (rawImages.length === 0) {
    rejectEdit('IMAGE_REQUIRED', 'At least one reference `image` (or `image[]`) is required for `/v1/images/edits`.', 400, 'image');
  }

  const { image: _omitSingleImage, ...rest } = body;
  return normalizeImageGenerationRequest(
    {
      ...rest,
      images: rawImages,
    },
    {
      maxReferenceImages,
      maxPromptBytes,
      defaultModel,
      allowAutoModel,
    },
  );
}

export async function parseMultipartImageEditPayload(
  rawBytes,
  contentType,
  { maxReferenceImages = MAX_IMAGE_GEN_REFERENCE_IMAGES } = {},
) {
  preScanMultipartBounds(rawBytes, contentType, { maxReferenceImages });

  let formData;
  try {
    formData = await new Response(rawBytes, {
      headers: { 'content-type': contentType },
    }).formData();
  } catch {
    rejectEdit('INVALID_MULTIPART_FORM', 'Malformed `multipart/form-data` payload.');
  }

  const scalarValues = Object.create(null);
  const imageEntries = [];

  for (const [key, value] of formData.entries()) {
    if (!ALLOWED_MULTIPART_FIELDS.has(key)) {
      rejectEdit('UNSUPPORTED_PARAMETER', `Unsupported multipart field "${key}".`, 400, key);
    }
    if (key === 'mask') {
      rejectEdit(
        'UNSUPPORTED_IMAGE_MASK',
        'Pixel `mask` inpainting is not supported; describe the region to edit in `prompt` instead.',
        400,
        'mask',
      );
    }
    if (key === 'image' || key === 'image[]') {
      imageEntries.push(value);
      continue;
    }
    if (Object.hasOwn(scalarValues, key)) {
      rejectEdit('INVALID_REQUEST_BODY', `Duplicate multipart field "${key}".`, 400, key);
    }
    if (typeof value !== 'string') {
      rejectEdit('INVALID_REQUEST_BODY', `Multipart field "${key}" must be a text field, not a file.`, 400, key);
    }
    scalarValues[key] = value;
  }

  validateOpenAiImageAdvisoryOptions(scalarValues, { fromMultipart: true });

  if (imageEntries.length === 0) {
    rejectEdit('IMAGE_REQUIRED', 'At least one reference `image` (or `image[]`) is required for `/v1/images/edits`.', 400, 'image');
  }
  if (imageEntries.length > maxReferenceImages) {
    rejectEdit(
      'IMAGE_COUNT_EXCEEDED',
      `At most ${maxReferenceImages} reference images are supported for image editing.`,
      413,
      'image',
    );
  }

  let totalDecodedBytes = 0;
  const images = [];
  for (const entry of imageEntries) {
    if (typeof entry === 'string') {
      const trimmed = entry.trim();
      if (!trimmed.startsWith('data:image/')) {
        rejectEdit('INVALID_IMAGE_INPUT', 'Multipart `image` field must be an uploaded image file or `data:image/...` URL.', 400, 'image');
      }
      images.push(trimmed);
      continue;
    }
    if (!entry || typeof entry.arrayBuffer !== 'function') {
      rejectEdit('INVALID_IMAGE_INPUT', 'Invalid multipart `image` entry.', 400, 'image');
    }
    if (typeof entry.size === 'number' && entry.size > MAX_IMAGE_BYTES) {
      rejectEdit('IMAGE_TOO_LARGE', `Each reference image must be at most ${MAX_IMAGE_BYTES} bytes.`, 413, 'image');
    }
    const data = Buffer.from(await entry.arrayBuffer());
    if (data.length === 0) {
      rejectEdit('INVALID_IMAGE_BYTES', 'Uploaded reference image is empty.', 400, 'image');
    }
    if (data.length > MAX_IMAGE_BYTES) {
      rejectEdit('IMAGE_TOO_LARGE', `Each reference image must be at most ${MAX_IMAGE_BYTES} bytes.`, 413, 'image');
    }
    totalDecodedBytes += data.length;
    if (totalDecodedBytes > MAX_TOTAL_IMAGE_BYTES) {
      rejectEdit('IMAGES_TOO_LARGE', 'Total reference image bytes exceed the request limit.', 413, 'image');
    }
    const declaredMime = typeof entry.type === 'string'
      ? entry.type.split(';', 1)[0].trim().toLowerCase()
      : '';
    // Node 22 WHATWG FormData assigns "text/plain" when a file part omits Content-Type.
    const effectiveMime =
      !declaredMime || declaredMime === 'application/octet-stream' || declaredMime === 'text/plain'
        ? sniffImageMimeFromBytes(data)
        : declaredMime;
    if (!effectiveMime || !SUPPORTED_MIME_SET.has(effectiveMime)) {
      rejectEdit(
        'UNSUPPORTED_IMAGE_FORMAT',
        `Unsupported reference image format. Supported: ${SUPPORTED_IMAGE_MIMES.join(', ')}.`,
        400,
        'image',
      );
    }
    images.push({ data, mimeType: effectiveMime });
  }

  let parsedN;
  if (scalarValues.n !== undefined && scalarValues.n !== '') {
    parsedN = /^[0-9]+$/.test(scalarValues.n.trim()) ? Number(scalarValues.n.trim()) : scalarValues.n;
  }
  let parsedStream;
  if (scalarValues.stream !== undefined && scalarValues.stream !== '') {
    parsedStream = scalarValues.stream.trim().toLowerCase() === 'false' ? false : true;
  }

  const payload = {
    prompt: scalarValues.prompt,
    ...(scalarValues.model !== undefined && scalarValues.model !== '' ? { model: scalarValues.model } : {}),
    ...(parsedN !== undefined ? { n: parsedN } : {}),
    ...(scalarValues.size !== undefined && scalarValues.size !== '' ? { size: scalarValues.size } : {}),
    ...(scalarValues.aspect_ratio !== undefined && scalarValues.aspect_ratio !== '' ? { aspect_ratio: scalarValues.aspect_ratio } : {}),
    ...(scalarValues.quality !== undefined && scalarValues.quality !== '' ? { quality: scalarValues.quality } : {}),
    ...(scalarValues.response_format !== undefined && scalarValues.response_format !== '' ? { response_format: scalarValues.response_format } : {}),
    ...(scalarValues.background !== undefined && scalarValues.background !== '' ? { background: scalarValues.background } : {}),
    ...(scalarValues.moderation !== undefined && scalarValues.moderation !== '' ? { moderation: scalarValues.moderation } : {}),
    ...(scalarValues.input_fidelity !== undefined && scalarValues.input_fidelity !== '' ? { input_fidelity: scalarValues.input_fidelity } : {}),
    ...(parsedStream !== undefined ? { stream: parsedStream } : {}),
    ...(scalarValues.user !== undefined ? { user: scalarValues.user } : {}),
    images,
  };
  Object.defineProperty(payload, '__promptBytes', { value: rawBytes.length, enumerable: false });
  return payload;
}

export async function readAndNormalizeOpenAiImageEditRequest(
  req,
  {
    maxBodyBytes,
    budget = null,
    assertPromptByteLimit = null,
    maxReferenceImages = MAX_IMAGE_GEN_REFERENCE_IMAGES,
    maxPromptBytes = MAX_IMAGE_GEN_PROMPT_BYTES,
    defaultModel = 'nano-banana',
    allowAutoModel = false,
  } = {},
) {
  const contentType = String(req.headers['content-type'] ?? '').trim();
  if (/^multipart\/form-data\s*;/i.test(contentType)) {
    const rawBytes = await readRawBody(req, maxBodyBytes, { budget });
    if (req.aborted) return null;
    if (typeof assertPromptByteLimit === 'function') {
      const probe = {};
      Object.defineProperty(probe, '__promptBytes', { value: rawBytes.length, enumerable: false });
      assertPromptByteLimit(probe);
    }
    const payload = await parseMultipartImageEditPayload(rawBytes, contentType, { maxReferenceImages });
    const normalized = normalizeOpenAiImageEditBody(payload, {
      maxReferenceImages,
      maxPromptBytes,
      defaultModel,
      allowAutoModel,
    });
    return { body: payload, normalized };
  }
  if (/^application\/json(?:;|$)/i.test(contentType)) {
    const body = await readJson(req, maxBodyBytes, { budget });
    if (req.aborted) return null;
    if (typeof assertPromptByteLimit === 'function') {
      assertPromptByteLimit(body);
    }
    const normalized = normalizeOpenAiImageEditBody(body, {
      maxReferenceImages,
      maxPromptBytes,
      defaultModel,
      allowAutoModel,
    });
    return { body, normalized };
  }
  rejectEdit(
    'UNSUPPORTED_MEDIA_TYPE',
    'Content-Type must be `multipart/form-data` or `application/json` for `/v1/images/edits`.',
    415,
  );
}
