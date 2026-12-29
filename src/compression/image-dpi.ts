import type { Qpdf } from '@mssio/qpdf-wasm';
import {
  CompressionError,
  type DownsampleOptions,
  type DownsampleResult,
} from './types';
import { validateImageDpi } from './validation';

const INPUT_NAME = 'source.pdf';
const JSON_NAME = 'source.json';
const OUTPUT_NAME = 'dpi-optimized.pdf';
const IDENTITY_MATRIX = [1, 0, 0, 1, 0, 0] as const;
const OBJECT_REFERENCE = /^\d+ \d+ R$/;

type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;
interface JsonObject {
  [key: string]: JsonValue;
}
type JsonStream = {
  dict: JsonObject;
  data?: string;
};
type PdfObject = {
  value?: JsonValue;
  stream?: JsonStream;
};
type Matrix = [number, number, number, number, number, number];
type Token = {
  kind: 'number' | 'name' | 'word' | 'other';
  value: string | number;
};
type ImagePlacement = {
  widthPoints: number;
  heightPoints: number;
  userUnit: number;
};

function isObject(value: JsonValue | undefined): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPdfObject(value: JsonValue | undefined): value is PdfObject {
  return isObject(value) && (isObject(value.stream) || 'value' in value);
}

function isStream(value: JsonValue | undefined): value is JsonStream {
  return isObject(value) && isObject(value.dict) && typeof value.data === 'string';
}

function getReferenceKey(value: JsonValue | undefined): string | undefined {
  if (typeof value !== 'string' || !OBJECT_REFERENCE.test(value)) {
    return undefined;
  }
  return `obj:${value}`;
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

function copyToArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

function matrixFromValue(value: JsonValue | undefined): Matrix | undefined {
  if (
    !Array.isArray(value) ||
    value.length !== 6 ||
    !value.every((entry): entry is number => typeof entry === 'number' && Number.isFinite(entry))
  ) {
    return undefined;
  }
  return [value[0], value[1], value[2], value[3], value[4], value[5]];
}

function multiplyMatrices(left: Matrix, right: Matrix): Matrix {
  return [
    left[0] * right[0] + left[2] * right[1],
    left[1] * right[0] + left[3] * right[1],
    left[0] * right[2] + left[2] * right[3],
    left[1] * right[2] + left[3] * right[3],
    left[0] * right[4] + left[2] * right[5] + left[4],
    left[1] * right[4] + left[3] * right[5] + left[5],
  ];
}

function unescapePdfName(value: string): string {
  return value.replace(/#([0-9a-f]{2})/gi, (_match, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
}

function tokenizeContent(source: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  while (index < source.length) {
    const character = source[index];
    if (/\s/.test(character)) {
      index += 1;
      continue;
    }
    if (character === '%') {
      while (index < source.length && source[index] !== '\n' && source[index] !== '\r') {
        index += 1;
      }
      continue;
    }
    if (character === '(') {
      index += 1;
      let depth = 1;
      while (index < source.length && depth > 0) {
        if (source[index] === '\\') {
          index += 2;
        } else {
          if (source[index] === '(') {
            depth += 1;
          } else if (source[index] === ')') {
            depth -= 1;
          }
          index += 1;
        }
      }
      tokens.push({ kind: 'other', value: '' });
      continue;
    }
    if (character === '<' && source[index + 1] !== '<') {
      index += 1;
      while (index < source.length && source[index] !== '>') {
        index += 1;
      }
      index += 1;
      tokens.push({ kind: 'other', value: '' });
      continue;
    }
    if (character === '/') {
      const start = ++index;
      while (index < source.length && !/[\s()[\]{}<>/%]/.test(source[index])) {
        index += 1;
      }
      tokens.push({
        kind: 'name',
        value: `/${unescapePdfName(source.slice(start, index))}`,
      });
      continue;
    }
    if (/[\[\]{}<>]/.test(character)) {
      tokens.push({ kind: 'other', value: character });
      index += 1;
      continue;
    }
    const start = index;
    while (index < source.length && !/[\s()[\]{}<>/%]/.test(source[index])) {
      index += 1;
    }
    if (index === start) {
      index += 1;
      tokens.push({ kind: 'other', value: '' });
      continue;
    }
    const word = source.slice(start, index);
    const number = Number(word);
    tokens.push(
      word !== '' && Number.isFinite(number)
        ? { kind: 'number', value: number }
        : { kind: 'word', value: word },
    );
  }
  return tokens;
}

function streamData(stream: JsonStream): Uint8Array | undefined {
  if (typeof stream.data !== 'string') {
    return undefined;
  }
  return decodeBase64(stream.data);
}

function getObjectValue(
  value: JsonValue | undefined,
  objects: JsonObject,
): JsonValue | undefined {
  const referenceKey = getReferenceKey(value);
  if (!referenceKey) {
    return value;
  }
  const object = objects[referenceKey];
  return isPdfObject(object) ? object.value : undefined;
}

function getStreamForValue(
  value: JsonValue | undefined,
  objects: JsonObject,
): JsonStream | undefined {
  const referenceKey = getReferenceKey(value);
  if (!referenceKey) {
    return undefined;
  }
  const object = objects[referenceKey];
  return isPdfObject(object) && isStream(object.stream) ? object.stream : undefined;
}

function readResourceXObject(
  resourcesValue: JsonValue | undefined,
  name: string,
  objects: JsonObject,
): { key: string; value: PdfObject } | undefined {
  const resources = getObjectValue(resourcesValue, objects);
  if (!isObject(resources)) {
    return undefined;
  }
  const xobjects = getObjectValue(resources['/XObject'], objects);
  if (!isObject(xobjects)) {
    return undefined;
  }
  const referenceKey = getReferenceKey(xobjects[name]);
  if (!referenceKey) {
    return undefined;
  }
  const object = objects[referenceKey];
  return isPdfObject(object) ? { key: referenceKey, value: object } : undefined;
}

function normalizeFilter(filterValue: JsonValue | undefined): string | undefined {
  if (typeof filterValue === 'string') {
    return filterValue;
  }
  if (Array.isArray(filterValue) && filterValue.length === 1 && typeof filterValue[0] === 'string') {
    return filterValue[0];
  }
  return undefined;
}

async function decodeContentStream(stream: JsonStream): Promise<string | undefined> {
  const bytes = streamData(stream);
  if (!bytes) {
    return undefined;
  }
  const filter = normalizeFilter(stream.dict['/Filter']);
  if (stream.dict['/Filter'] === undefined) {
    return new TextDecoder('latin1').decode(bytes);
  }
  if (filter === '/FlateDecode') {
    const decompressed = await new Response(
      new Blob([copyToArrayBuffer(bytes)])
        .stream()
        .pipeThrough(new DecompressionStream('deflate')),
    ).arrayBuffer();
    return new TextDecoder('latin1').decode(decompressed);
  }
  return undefined;
}

async function scanContent(
  source: string,
  resources: JsonValue | undefined,
  initialMatrix: Matrix,
  userUnit: number,
  objects: JsonObject,
  placements: Map<string, ImagePlacement[]>,
  formStack: Set<string>,
): Promise<boolean> {
  const tokens = tokenizeContent(source);
  const operands: Token[] = [];
  const matrixStack: Matrix[] = [];
  let currentMatrix = initialMatrix;

  for (const token of tokens) {
    if (token.kind !== 'word') {
      operands.push(token);
      continue;
    }

    const operator = token.value;
    if (operator === 'BI') {
      return false;
    }
    if (operator === 'q') {
      matrixStack.push([...currentMatrix]);
    } else if (operator === 'Q') {
      const restored = matrixStack.pop();
      if (!restored) {
        return false;
      }
      currentMatrix = restored;
    } else if (operator === 'cm') {
      const values = operands.slice(-6).map((operand) =>
        operand.kind === 'number' ? operand.value : Number.NaN,
      );
      if (values.length !== 6 || values.some((value) => !Number.isFinite(value))) {
        return false;
      }
      currentMatrix = multiplyMatrices(currentMatrix, values as Matrix);
    } else if (operator === 'Do') {
      const nameToken = operands.at(-1);
      if (nameToken?.kind !== 'name') {
        return false;
      }
      const object = readResourceXObject(
        resources,
        String(nameToken.value),
        objects,
      );
      if (object && object.value.stream) {
        const dictionary = object.value.stream.dict;
        if (dictionary['/Subtype'] === '/Image') {
          const width = Math.hypot(currentMatrix[0], currentMatrix[1]);
          const height = Math.hypot(currentMatrix[2], currentMatrix[3]);
          const imagePlacements = placements.get(object.key) ?? [];
          imagePlacements.push({ widthPoints: width, heightPoints: height, userUnit });
          placements.set(object.key, imagePlacements);
        } else if (dictionary['/Subtype'] === '/Form') {
          if (formStack.has(object.key)) {
            return false;
          }
          const formSource = await decodeContentStream(object.value.stream);
          const formMatrix = matrixFromValue(dictionary['/Matrix']) ?? [...IDENTITY_MATRIX];
          const formResources = dictionary['/Resources'] ?? resources;
          formStack.add(object.key);
          const formParsed =
            formSource !== undefined &&
            (await scanContent(
              formSource,
              formResources,
              multiplyMatrices(currentMatrix, formMatrix),
              userUnit,
              objects,
              placements,
              formStack,
            ));
          formStack.delete(object.key);
          if (!formParsed) {
            return false;
          }
        }
      }
    }
    operands.length = 0;
  }
  return matrixStack.length === 0;
}

function getInheritedPageValue(
  page: JsonObject,
  key: string,
  objects: JsonObject,
): JsonValue | undefined {
  let current: JsonValue | undefined = page;
  const visited = new Set<string>();
  while (isObject(current)) {
    if (key in current) {
      return current[key];
    }
    const parentKey = getReferenceKey(current['/Parent']);
    if (!parentKey || visited.has(parentKey)) {
      return undefined;
    }
    visited.add(parentKey);
    const parent = objects[parentKey];
    current = isPdfObject(parent) ? parent.value : undefined;
  }
  return undefined;
}

async function collectImagePlacements(
  objects: JsonObject,
): Promise<{ placements: Map<string, ImagePlacement[]>; scanFailed: boolean }> {
  const placements = new Map<string, ImagePlacement[]>();
  let anyPageFailed = false;
  for (const [, objectValue] of Object.entries(objects)) {
    if (!isPdfObject(objectValue) || !isObject(objectValue.value)) {
      continue;
    }
    const page = objectValue.value;
    if (page['/Type'] !== '/Page') {
      continue;
    }

    const resources = getInheritedPageValue(page, '/Resources', objects);
    const contents = getInheritedPageValue(page, '/Contents', objects);
    const streams = contents === undefined ? [] : Array.isArray(contents) ? contents : [contents];
    let source = '';
    let pageDecodeFailed = false;
    for (const content of streams) {
      const stream = getStreamForValue(content, objects);
      if (!stream) {
        pageDecodeFailed = true;
        break;
      }
      const decoded = await decodeContentStream(stream);
      if (decoded === undefined) {
        pageDecodeFailed = true;
        break;
      }
      source += `${decoded}\n`;
    }
    if (pageDecodeFailed) {
      anyPageFailed = true;
      continue;
    }

    const unitValue = getInheritedPageValue(page, '/UserUnit', objects);
    const userUnit = typeof unitValue === 'number' && unitValue > 0 ? unitValue : 1;
    const pagePlacements = new Map<string, ImagePlacement[]>();
    const parsed = await scanContent(
      source,
      resources,
      [...IDENTITY_MATRIX],
      userUnit,
      objects,
      pagePlacements,
      new Set(),
    );
    if (!parsed) {
      anyPageFailed = true;
      continue;
    }
    for (const [key, list] of pagePlacements.entries()) {
      const existing = placements.get(key) ?? [];
      existing.push(...list);
      placements.set(key, existing);
    }
  }
  return { placements, scanFailed: anyPageFailed && placements.size === 0 };
}

function readFilter(stream: JsonStream): string | undefined {
  return normalizeFilter(stream.dict['/Filter']);
}

function readDimensions(dictionary: JsonObject): { width: number; height: number } | undefined {
  const width = dictionary['/Width'];
  const height = dictionary['/Height'];
  if (
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1
  ) {
    return undefined;
  }
  return { width, height };
}

function targetDimensions(
  dimensions: { width: number; height: number },
  imagePlacements: ImagePlacement[],
  targetDpi: number,
): { width: number; height: number } {
  let maxWidthInches = 0;
  let maxHeightInches = 0;
  for (const placement of imagePlacements) {
    maxWidthInches = Math.max(
      maxWidthInches,
      (placement.widthPoints * placement.userUnit) / 72,
    );
    maxHeightInches = Math.max(
      maxHeightInches,
      (placement.heightPoints * placement.userUnit) / 72,
    );
  }
  return {
    width: Math.max(1, Math.min(dimensions.width, Math.ceil(maxWidthInches * targetDpi))),
    height: Math.max(1, Math.min(dimensions.height, Math.ceil(maxHeightInches * targetDpi))),
  };
}

function describeSkipReason(dictionary: JsonObject, objects: JsonObject): string {
  if (dictionary['/ImageMask'] === true) {
    return 'ImageMask';
  }
  if (dictionary['/Mask'] !== undefined) {
    return 'Mask';
  }
  const filter = normalizeFilter(dictionary['/Filter']);
  if (filter && filter !== '/DCTDecode') {
    return filter.replace(/^\//, '');
  }
  if (Array.isArray(dictionary['/Filter']) && dictionary['/Filter'].length > 1) {
    return 'MultiFilter';
  }
  const bpc = dictionary['/BitsPerComponent'];
  if (typeof bpc === 'number' && ![1, 2, 4, 8].includes(bpc)) {
    return `bpc=${bpc}`;
  }
  const cs = dictionary['/ColorSpace'];
  if (typeof cs === 'string') {
    return cs.replace(/^\//, '');
  }
  if (Array.isArray(cs) && typeof cs[0] === 'string') {
    if (cs[0] === '/ICCBased') {
      const profileStream = getStreamForValue(cs[1], objects);
      const n = profileStream?.dict['/N'];
      return `ICCBased(N=${String(n ?? '?')})`;
    }
    return cs[0].replace(/^\//, '');
  }
  if (dictionary['/Decode'] !== undefined) {
    return 'Decode';
  }
  return 'Other';
}

function resolveColorChannels(
  dictionary: JsonObject,
  objects: JsonObject,
): { channels: 1 | 3; isIccBased: boolean } | undefined {
  if (
    dictionary['/BitsPerComponent'] !== 8 ||
    dictionary['/Mask'] !== undefined ||
    dictionary['/ImageMask'] === true
  ) {
    return undefined;
  }
  const colorSpace = dictionary['/ColorSpace'];
  if (colorSpace === '/DeviceGray') {
    return { channels: 1, isIccBased: false };
  }
  if (colorSpace === '/DeviceRGB') {
    return { channels: 3, isIccBased: false };
  }
  if (Array.isArray(colorSpace) && colorSpace[0] === '/ICCBased') {
    const profileStream = getStreamForValue(colorSpace[1], objects);
    if (profileStream) {
      const components = profileStream.dict['/N'];
      if (components === 1) {
        return { channels: 1, isIccBased: true };
      }
      if (components === 3) {
        return { channels: 3, isIccBased: true };
      }
    }
  }
  return undefined;
}

function getDecodeRange(
  dictionary: JsonObject,
  componentCount: number,
): number[] | undefined {
  const decode = dictionary['/Decode'];
  if (decode === undefined) {
    return undefined;
  }
  if (
    Array.isArray(decode) &&
    decode.length === componentCount * 2 &&
    decode.every((v): v is number => typeof v === 'number' && Number.isFinite(v))
  ) {
    return decode;
  }
  return undefined;
}

function isIdentityDecode(decode: number[] | undefined): boolean {
  if (!decode) {
    return true;
  }
  for (let i = 0; i < decode.length; i += 2) {
    if (decode[i] !== 0 || decode[i + 1] !== 1) {
      return false;
    }
  }
  return true;
}

function parsePdfStringBytes(value: JsonValue | undefined): Uint8Array | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  if (value.startsWith('b:')) {
    const hex = value.slice(2);
    if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
      return undefined;
    }
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i += 1) {
      out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    }
    return out;
  }
  if (value.startsWith('u:')) {
    const str = value.slice(2);
    const out = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i += 1) {
      out[i] = str.charCodeAt(i) & 0xff;
    }
    return out;
  }
  return undefined;
}

function unpackLowBpcIndices(
  data: Uint8Array,
  width: number,
  height: number,
  bpc: 1 | 2 | 4 | 8,
): Uint8Array | undefined {
  if (bpc === 8) {
    return data.byteLength === width * height ? data : undefined;
  }
  const rowBytes = Math.ceil((width * bpc) / 8);
  if (data.byteLength < rowBytes * height) {
    return undefined;
  }
  const mask = (1 << bpc) - 1;
  const out = new Uint8Array(width * height);
  let outIdx = 0;
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * rowBytes;
    for (let x = 0; x < width; x += 1) {
      const bitPos = x * bpc;
      const byteVal = data[rowStart + (bitPos >> 3)];
      const shift = 8 - bpc - (bitPos & 7);
      out[outIdx] = (byteVal >> shift) & mask;
      outIdx += 1;
    }
  }
  return out;
}

function decodeCmykToRgb(data: Uint8Array, decode: number[] | undefined): Uint8Array {
  const pixelCount = Math.floor(data.byteLength / 4);
  const rgb = new Uint8Array(pixelCount * 3);
  for (let i = 0, src = 0, dst = 0; i < pixelCount; i += 1, src += 4, dst += 3) {
    let c = data[src] / 255;
    let m = data[src + 1] / 255;
    let y = data[src + 2] / 255;
    let k = data[src + 3] / 255;
    if (decode) {
      c = decode[0] + c * (decode[1] - decode[0]);
      m = decode[2] + m * (decode[3] - decode[2]);
      y = decode[4] + y * (decode[5] - decode[4]);
      k = decode[6] + k * (decode[7] - decode[6]);
    }
    rgb[dst] = Math.round(255 * Math.max(0, Math.min(1, (1 - c) * (1 - k))));
    rgb[dst + 1] = Math.round(255 * Math.max(0, Math.min(1, (1 - m) * (1 - k))));
    rgb[dst + 2] = Math.round(255 * Math.max(0, Math.min(1, (1 - y) * (1 - k))));
  }
  return rgb;
}

function tryDecodeRawToRgbOrGray(
  dictionary: JsonObject,
  objects: JsonObject,
  sourceData: Uint8Array,
  width: number,
  height: number,
): { data: Uint8Array; channels: 1 | 3 } | undefined {
  if (dictionary['/Mask'] !== undefined || dictionary['/ImageMask'] === true) {
    return undefined;
  }
  const bpc = dictionary['/BitsPerComponent'];
  if (bpc !== 1 && bpc !== 2 && bpc !== 4 && bpc !== 8) {
    return undefined;
  }
  const cs = dictionary['/ColorSpace'];

  // DeviceGray / ICCBased(N=1) with 1, 2, 4, or 8 bpc
  const isGray =
    cs === '/DeviceGray' ||
    (Array.isArray(cs) &&
      cs[0] === '/ICCBased' &&
      getStreamForValue(cs[1], objects)?.dict['/N'] === 1);
  if (isGray) {
    const indices = unpackLowBpcIndices(sourceData, width, height, bpc);
    if (!indices) {
      return undefined;
    }
    const maxVal = (1 << bpc) - 1;
    const decode = getDecodeRange(dictionary, 1);
    const out = new Uint8Array(width * height);
    for (let i = 0; i < out.length; i += 1) {
      let v = indices[i] / maxVal;
      if (decode) {
        v = decode[0] + v * (decode[1] - decode[0]);
      }
      out[i] = Math.round(Math.max(0, Math.min(1, v)) * 255);
    }
    return { data: out, channels: 1 };
  }

  // DeviceRGB / ICCBased(N=3) with 8 bpc
  const isRgb =
    cs === '/DeviceRGB' ||
    (Array.isArray(cs) &&
      cs[0] === '/ICCBased' &&
      getStreamForValue(cs[1], objects)?.dict['/N'] === 3);
  if (isRgb && bpc === 8 && sourceData.byteLength === width * height * 3) {
    const decode = getDecodeRange(dictionary, 3);
    if (isIdentityDecode(decode)) {
      return { data: sourceData, channels: 3 };
    }
    if (decode) {
      const out = new Uint8Array(sourceData.length);
      for (let i = 0; i < sourceData.length; i += 3) {
        out[i] = Math.round(
          Math.max(0, Math.min(1, decode[0] + (sourceData[i] / 255) * (decode[1] - decode[0]))) * 255,
        );
        out[i + 1] = Math.round(
          Math.max(0, Math.min(1, decode[2] + (sourceData[i + 1] / 255) * (decode[3] - decode[2]))) * 255,
        );
        out[i + 2] = Math.round(
          Math.max(0, Math.min(1, decode[4] + (sourceData[i + 2] / 255) * (decode[5] - decode[4]))) * 255,
        );
      }
      return { data: out, channels: 3 };
    }
  }

  // DeviceCMYK / ICCBased(N=4) with 8 bpc
  const isCmyk =
    cs === '/DeviceCMYK' ||
    (Array.isArray(cs) &&
      cs[0] === '/ICCBased' &&
      getStreamForValue(cs[1], objects)?.dict['/N'] === 4);
  if (isCmyk && bpc === 8 && sourceData.byteLength === width * height * 4) {
    const decode = getDecodeRange(dictionary, 4);
    return { data: decodeCmykToRgb(sourceData, decode), channels: 3 };
  }

  // Indexed color space: ['/Indexed', base, hival, lookup]
  if (Array.isArray(cs) && cs[0] === '/Indexed' && cs.length >= 4) {
    const baseCs = getObjectValue(cs[1], objects) ?? cs[1];
    const hival = cs[2];
    if (typeof hival !== 'number' || !Number.isInteger(hival) || hival < 0 || hival > 255) {
      return undefined;
    }
    const lookupStream = getStreamForValue(cs[3], objects);
    const lookupBytes = lookupStream
      ? streamData(lookupStream)
      : parsePdfStringBytes(getObjectValue(cs[3], objects) ?? cs[3]);
    if (!lookupBytes) {
      return undefined;
    }
    let baseChannels = 0;
    if (
      baseCs === '/DeviceGray' ||
      (Array.isArray(baseCs) &&
        baseCs[0] === '/ICCBased' &&
        getStreamForValue(baseCs[1], objects)?.dict['/N'] === 1)
    ) {
      baseChannels = 1;
    } else if (
      baseCs === '/DeviceRGB' ||
      (Array.isArray(baseCs) &&
        baseCs[0] === '/ICCBased' &&
        getStreamForValue(baseCs[1], objects)?.dict['/N'] === 3)
    ) {
      baseChannels = 3;
    } else if (
      baseCs === '/DeviceCMYK' ||
      (Array.isArray(baseCs) &&
        baseCs[0] === '/ICCBased' &&
        getStreamForValue(baseCs[1], objects)?.dict['/N'] === 4)
    ) {
      baseChannels = 4;
    } else {
      return undefined;
    }
    if (lookupBytes.byteLength < (hival + 1) * baseChannels) {
      return undefined;
    }
    const indices = unpackLowBpcIndices(sourceData, width, height, bpc);
    if (!indices) {
      return undefined;
    }
    if (baseChannels === 1) {
      const out = new Uint8Array(width * height);
      for (let i = 0; i < out.length; i += 1) {
        out[i] = lookupBytes[Math.min(hival, indices[i])];
      }
      return { data: out, channels: 1 };
    }
    const out = new Uint8Array(width * height * 3);
    for (let i = 0, dst = 0; i < indices.length; i += 1, dst += 3) {
      const entryOffset = Math.min(hival, indices[i]) * baseChannels;
      if (baseChannels === 3) {
        out[dst] = lookupBytes[entryOffset];
        out[dst + 1] = lookupBytes[entryOffset + 1];
        out[dst + 2] = lookupBytes[entryOffset + 2];
      } else {
        const c = lookupBytes[entryOffset] / 255;
        const m = lookupBytes[entryOffset + 1] / 255;
        const y = lookupBytes[entryOffset + 2] / 255;
        const k = lookupBytes[entryOffset + 3] / 255;
        out[dst] = Math.round(255 * (1 - c) * (1 - k));
        out[dst + 1] = Math.round(255 * (1 - m) * (1 - k));
        out[dst + 2] = Math.round(255 * (1 - y) * (1 - k));
      }
    }
    return { data: out, channels: 3 };
  }

  return undefined;
}

function applyGrayscaleToImageData(imageData: ImageData): void {
  const pixels = imageData.data;
  for (let offset = 0; offset < pixels.length; offset += 4) {
    const gray = Math.round(
      0.299 * pixels[offset] + 0.587 * pixels[offset + 1] + 0.114 * pixels[offset + 2],
    );
    pixels[offset] = gray;
    pixels[offset + 1] = gray;
    pixels[offset + 2] = gray;
  }
}

function clampJpegQuality(quality: number | undefined): number {
  if (quality === undefined || !Number.isFinite(quality)) {
    return 0.94;
  }
  return Math.max(0.01, Math.min(1, quality / 100));
}

async function resizeJpeg(
  data: Uint8Array,
  width: number,
  height: number,
  targetWidth: number,
  targetHeight: number,
  grayscale: boolean,
  jpegQualityFraction: number,
): Promise<Uint8Array> {
  const bitmap = await createImageBitmap(
    new Blob([copyToArrayBuffer(data)], {
      type: 'image/jpeg',
    }),
  );
  try {
    if (bitmap.width !== width || bitmap.height !== height) {
      throw new CompressionError(
        'ENGINE_FAILED',
        'Dimensi JPEG tertanam tidak cocok dengan struktur PDF.',
      );
    }
    const canvas = new OffscreenCanvas(targetWidth, targetHeight);
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) {
      throw new CompressionError('ENGINE_FAILED', 'Canvas tidak tersedia untuk memproses gambar.');
    }
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
    context.drawImage(bitmap, 0, 0, targetWidth, targetHeight);
    if (grayscale) {
      const imageData = context.getImageData(0, 0, targetWidth, targetHeight);
      applyGrayscaleToImageData(imageData);
      context.putImageData(imageData, 0, 0);
    }
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: jpegQualityFraction });
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    bitmap.close();
  }
}

async function encodeRawPixelsToJpeg(
  data: Uint8Array,
  width: number,
  height: number,
  channels: 1 | 3,
  targetWidth: number,
  targetHeight: number,
  grayscale: boolean,
  jpegQualityFraction: number,
): Promise<Uint8Array> {
  const sourcePixels = new Uint8ClampedArray(width * height * 4);
  for (let sourceOffset = 0, pixelOffset = 0; sourceOffset < data.length; sourceOffset += channels) {
    if (channels === 1) {
      const gray = data[sourceOffset];
      sourcePixels[pixelOffset] = gray;
      sourcePixels[pixelOffset + 1] = gray;
      sourcePixels[pixelOffset + 2] = gray;
    } else {
      sourcePixels[pixelOffset] = data[sourceOffset];
      sourcePixels[pixelOffset + 1] = data[sourceOffset + 1];
      sourcePixels[pixelOffset + 2] = data[sourceOffset + 2];
    }
    sourcePixels[pixelOffset + 3] = 255;
    pixelOffset += 4;
  }

  const sourceCanvas = new OffscreenCanvas(width, height);
  const sourceContext = sourceCanvas.getContext('2d', { alpha: false });
  if (!sourceContext) {
    throw new CompressionError('ENGINE_FAILED', 'Canvas tidak tersedia untuk memproses gambar.');
  }
  sourceContext.putImageData(new ImageData(sourcePixels, width, height), 0, 0);

  const targetCanvas = new OffscreenCanvas(targetWidth, targetHeight);
  const targetContext = targetCanvas.getContext('2d', { alpha: false });
  if (!targetContext) {
    throw new CompressionError('ENGINE_FAILED', 'Canvas tidak tersedia untuk memproses gambar.');
  }
  targetContext.imageSmoothingEnabled = true;
  targetContext.imageSmoothingQuality = 'high';
  targetContext.drawImage(sourceCanvas, 0, 0, targetWidth, targetHeight);
  if (grayscale && channels === 3) {
    const imageData = targetContext.getImageData(0, 0, targetWidth, targetHeight);
    applyGrayscaleToImageData(imageData);
    targetContext.putImageData(imageData, 0, 0);
  }
  const blob = await targetCanvas.convertToBlob({ type: 'image/jpeg', quality: jpegQualityFraction });
  return new Uint8Array(await blob.arrayBuffer());
}

async function resizeFlate(
  data: Uint8Array,
  width: number,
  height: number,
  channels: 1 | 3,
  targetWidth: number,
  targetHeight: number,
  grayscale: boolean,
): Promise<{ bytes: Uint8Array; outputChannels: 1 | 3 }> {
  if (data.byteLength !== width * height * channels) {
    throw new CompressionError(
      'ENGINE_FAILED',
      'Format piksel Flate tertanam tidak didukung untuk penurunan DPI.',
    );
  }

  const sourcePixels = new Uint8ClampedArray(width * height * 4);
  for (let sourceOffset = 0, pixelOffset = 0; sourceOffset < data.length; sourceOffset += channels) {
    if (channels === 1) {
      const gray = data[sourceOffset];
      sourcePixels[pixelOffset] = gray;
      sourcePixels[pixelOffset + 1] = gray;
      sourcePixels[pixelOffset + 2] = gray;
    } else {
      sourcePixels[pixelOffset] = data[sourceOffset];
      sourcePixels[pixelOffset + 1] = data[sourceOffset + 1];
      sourcePixels[pixelOffset + 2] = data[sourceOffset + 2];
    }
    sourcePixels[pixelOffset + 3] = 255;
    pixelOffset += 4;
  }

  const sourceCanvas = new OffscreenCanvas(width, height);
  const sourceContext = sourceCanvas.getContext('2d', { alpha: false });
  if (!sourceContext) {
    throw new CompressionError('ENGINE_FAILED', 'Canvas tidak tersedia untuk memproses gambar.');
  }
  sourceContext.putImageData(new ImageData(sourcePixels, width, height), 0, 0);

  const targetCanvas = new OffscreenCanvas(targetWidth, targetHeight);
  const targetContext = targetCanvas.getContext('2d', { alpha: false });
  if (!targetContext) {
    throw new CompressionError('ENGINE_FAILED', 'Canvas tidak tersedia untuk memproses gambar.');
  }
  targetContext.imageSmoothingEnabled = true;
  targetContext.imageSmoothingQuality = 'high';
  targetContext.drawImage(sourceCanvas, 0, 0, targetWidth, targetHeight);
  const pixels = targetContext.getImageData(0, 0, targetWidth, targetHeight).data;
  const outputChannels: 1 | 3 = grayscale || channels === 1 ? 1 : 3;
  const samples = new Uint8Array(targetWidth * targetHeight * outputChannels);
  for (let pixelOffset = 0, sampleOffset = 0; sampleOffset < samples.length; sampleOffset += outputChannels) {
    if (outputChannels === 1) {
      samples[sampleOffset] =
        channels === 1
          ? pixels[pixelOffset]
          : Math.round(
              0.299 * pixels[pixelOffset] +
                0.587 * pixels[pixelOffset + 1] +
                0.114 * pixels[pixelOffset + 2],
            );
    } else {
      samples[sampleOffset] = pixels[pixelOffset];
      samples[sampleOffset + 1] = pixels[pixelOffset + 1];
      samples[sampleOffset + 2] = pixels[pixelOffset + 2];
    }
    pixelOffset += 4;
  }

  const compression = new CompressionStream('deflate');
  const compressed = await new Response(
    new Blob([copyToArrayBuffer(samples)]).stream().pipeThrough(compression),
  ).arrayBuffer();
  return { bytes: new Uint8Array(compressed), outputChannels };
}

async function tryResizeSmask(
  smaskRef: JsonValue | undefined,
  objects: JsonObject,
  baseWidth: number,
  baseHeight: number,
  targetWidth: number,
  targetHeight: number,
): Promise<boolean> {
  if (smaskRef === undefined) {
    return true;
  }
  const smaskStream = getStreamForValue(smaskRef, objects);
  if (!smaskStream || !smaskStream.data) {
    return false;
  }
  const smaskDict = smaskStream.dict;
  const smaskDims = readDimensions(smaskDict);
  const smaskFilter = readFilter(smaskStream);
  if (
    !smaskDims ||
    smaskDims.width !== baseWidth ||
    smaskDims.height !== baseHeight ||
    smaskDict['/BitsPerComponent'] !== 8 ||
    smaskDict['/ColorSpace'] !== '/DeviceGray' ||
    (smaskFilter !== undefined && smaskDict['/Filter'] !== undefined)
  ) {
    return false;
  }
  const smaskData = decodeBase64(smaskStream.data);
  if (smaskData.byteLength !== smaskDims.width * smaskDims.height) {
    return false;
  }
  const resized = await resizeFlate(
    smaskData,
    smaskDims.width,
    smaskDims.height,
    1,
    targetWidth,
    targetHeight,
    false,
  );
  smaskStream.data = encodeBase64(resized.bytes);
  smaskDict['/Width'] = targetWidth;
  smaskDict['/Height'] = targetHeight;
  smaskDict['/Filter'] = '/FlateDecode';
  delete smaskDict['/DecodeParms'];
  return true;
}

async function processImage(
  image: PdfObject,
  objects: JsonObject,
  dimensions: { width: number; height: number },
  target: { width: number; height: number },
  grayscale: boolean,
  requestedJpegQuality: number | undefined,
  isSoftMask: boolean,
): Promise<{
  modified: boolean;
  resized: boolean;
  grayscaled: boolean;
  recompressed: boolean;
  skipReason?: string;
}> {
  const stream = image.stream;
  if (!stream || !stream.data) {
    return { modified: false, resized: false, grayscaled: false, recompressed: false, skipReason: 'EmptyStream' };
  }
  const dictionary = stream.dict;
  const filter = readFilter(stream);
  const filterSupported = filter === '/DCTDecode' || (filter === undefined && dictionary['/Filter'] === undefined);
  if (!filterSupported) {
    return {
      modified: false,
      resized: false,
      grayscaled: false,
      recompressed: false,
      skipReason: describeSkipReason(dictionary, objects),
    };
  }
  if (
    typeof OffscreenCanvas === 'undefined' ||
    (filter === '/DCTDecode' && typeof createImageBitmap !== 'function') ||
    (filter === undefined && typeof CompressionStream === 'undefined')
  ) {
    return { modified: false, resized: false, grayscaled: false, recompressed: false, skipReason: 'NoCanvas' };
  }

  let isResized = target.width !== dimensions.width || target.height !== dimensions.height;
  const shouldRecompress = requestedJpegQuality !== undefined && !isSoftMask;
  const qualityFraction = clampJpegQuality(requestedJpegQuality);

  if (filter === '/DCTDecode') {
    const colorInfo = resolveColorChannels(dictionary, objects);
    if (!colorInfo) {
      return {
        modified: false,
        resized: false,
        grayscaled: false,
        recompressed: false,
        skipReason: describeSkipReason(dictionary, objects),
      };
    }
    const shouldGrayscale = grayscale && colorInfo.channels === 3 && !isSoftMask;
    if (!isResized && !shouldGrayscale && !shouldRecompress) {
      return { modified: false, resized: false, grayscaled: false, recompressed: false };
    }
    if (isResized && dictionary['/SMask'] !== undefined) {
      const smaskOk = await tryResizeSmask(
        dictionary['/SMask'],
        objects,
        dimensions.width,
        dimensions.height,
        target.width,
        target.height,
      );
      if (!smaskOk) {
        isResized = false;
        target = { width: dimensions.width, height: dimensions.height };
        if (!shouldGrayscale && !shouldRecompress) {
          return { modified: false, resized: false, grayscaled: false, recompressed: false, skipReason: 'SMask' };
        }
      }
    }
    const sourceData = decodeBase64(stream.data);
    const targetData = await resizeJpeg(
      sourceData,
      dimensions.width,
      dimensions.height,
      target.width,
      target.height,
      shouldGrayscale,
      qualityFraction,
    );
    if (!isResized && !shouldGrayscale && targetData.byteLength >= sourceData.byteLength) {
      return { modified: false, resized: false, grayscaled: false, recompressed: false };
    }
    stream.data = encodeBase64(targetData);
    dictionary['/ColorSpace'] = '/DeviceRGB';
    dictionary['/Width'] = target.width;
    dictionary['/Height'] = target.height;
    dictionary['/BitsPerComponent'] = 8;
    delete dictionary['/DecodeParms'];
    delete dictionary['/Decode'];
    return {
      modified: true,
      resized: isResized,
      grayscaled: shouldGrayscale,
      recompressed: shouldRecompress,
    };
  }

  // Raw uncompressed stream (qpdf already decompressed Flate streams):
  const sourceData = decodeBase64(stream.data);
  const decoded = tryDecodeRawToRgbOrGray(
    dictionary,
    objects,
    sourceData,
    dimensions.width,
    dimensions.height,
  );
  if (!decoded) {
    return {
      modified: false,
      resized: false,
      grayscaled: false,
      recompressed: false,
      skipReason: describeSkipReason(dictionary, objects),
    };
  }
  const shouldGrayscale = grayscale && decoded.channels === 3 && !isSoftMask;
  if (!isResized && !shouldGrayscale && !shouldRecompress) {
    return { modified: false, resized: false, grayscaled: false, recompressed: false };
  }
  if (isResized && dictionary['/SMask'] !== undefined) {
    const smaskOk = await tryResizeSmask(
      dictionary['/SMask'],
      objects,
      dimensions.width,
      dimensions.height,
      target.width,
      target.height,
    );
    if (!smaskOk) {
      isResized = false;
      target = { width: dimensions.width, height: dimensions.height };
      if (!shouldGrayscale && !shouldRecompress) {
        return { modified: false, resized: false, grayscaled: false, recompressed: false, skipReason: 'SMask' };
      }
    }
  }

  if (shouldRecompress) {
    const jpegData = await encodeRawPixelsToJpeg(
      decoded.data,
      dimensions.width,
      dimensions.height,
      decoded.channels,
      target.width,
      target.height,
      shouldGrayscale,
      qualityFraction,
    );
    const flateResult = await resizeFlate(
      decoded.data,
      dimensions.width,
      dimensions.height,
      decoded.channels,
      target.width,
      target.height,
      shouldGrayscale,
    );
    if (jpegData.byteLength < flateResult.bytes.byteLength) {
      stream.data = encodeBase64(jpegData);
      dictionary['/Filter'] = '/DCTDecode';
      dictionary['/ColorSpace'] = '/DeviceRGB';
      dictionary['/Width'] = target.width;
      dictionary['/Height'] = target.height;
      dictionary['/BitsPerComponent'] = 8;
      delete dictionary['/DecodeParms'];
      delete dictionary['/Decode'];
      return {
        modified: true,
        resized: isResized,
        grayscaled: shouldGrayscale,
        recompressed: true,
      };
    }
    if (!isResized && !shouldGrayscale && flateResult.bytes.byteLength >= sourceData.byteLength) {
      return { modified: false, resized: false, grayscaled: false, recompressed: false };
    }
    stream.data = encodeBase64(flateResult.bytes);
    dictionary['/Filter'] = '/FlateDecode';
    dictionary['/ColorSpace'] = flateResult.outputChannels === 1 ? '/DeviceGray' : '/DeviceRGB';
    dictionary['/Width'] = target.width;
    dictionary['/Height'] = target.height;
    dictionary['/BitsPerComponent'] = 8;
    delete dictionary['/DecodeParms'];
    delete dictionary['/Decode'];
    return {
      modified: true,
      resized: isResized,
      grayscaled: shouldGrayscale,
      recompressed: false,
    };
  }

  const flateResult = await resizeFlate(
    decoded.data,
    dimensions.width,
    dimensions.height,
    decoded.channels,
    target.width,
    target.height,
    shouldGrayscale,
  );
  stream.data = encodeBase64(flateResult.bytes);
  dictionary['/Filter'] = '/FlateDecode';
  dictionary['/ColorSpace'] = flateResult.outputChannels === 1 ? '/DeviceGray' : '/DeviceRGB';
  dictionary['/Width'] = target.width;
  dictionary['/Height'] = target.height;
  dictionary['/BitsPerComponent'] = 8;
  delete dictionary['/DecodeParms'];
  delete dictionary['/Decode'];
  return {
    modified: true,
    resized: isResized,
    grayscaled: shouldGrayscale,
    recompressed: false,
  };
}

export async function downsamplePdfImages(
  qpdf: Qpdf,
  input: Uint8Array,
  targetDpi: number,
  onProgress?: (percent: number) => void,
  options?: DownsampleOptions,
): Promise<DownsampleResult> {
  validateImageDpi(targetDpi);
  const grayscale = Boolean(options?.grayscale);
  const requestedJpegQuality = options?.jpegQuality;

  const jsonResult = await qpdf.run(
    [
      '--suppress-recovery',
      '--stream-data=uncompress',
      '--json',
      '--json-stream-data=inline',
      INPUT_NAME,
    ],
    { files: { [INPUT_NAME]: input.slice() } },
  );
  if (jsonResult.exitCode !== 0) {
    throw new CompressionError(
      'ENGINE_FAILED',
      `qpdf gagal membaca objek PDF untuk DPI: ${jsonResult.stderr || jsonResult.stdout}`,
    );
  }

  let document: JsonObject;
  try {
    document = JSON.parse(jsonResult.stdout) as JsonObject;
  } catch (error) {
    throw new CompressionError('ENGINE_FAILED', 'qpdf menghasilkan struktur JSON yang tidak valid.', {
      cause: error,
    });
  }

  const qpdfData = document['qpdf'];
  if (!Array.isArray(qpdfData) || !isObject(qpdfData[1])) {
    throw new CompressionError('ENGINE_FAILED', 'Struktur objek PDF dari qpdf tidak valid.');
  }
  const objects = qpdfData[1];
  const scan = await collectImagePlacements(objects);
  const imageObjects = Object.entries(objects).filter(([, value]) => {
    if (!isPdfObject(value) || !isStream(value.stream)) {
      return false;
    }
    return value.stream.dict['/Subtype'] === '/Image';
  });

  // Track objects referenced as /SMask so we never corrupt alpha masks with lossy JPEG.
  const smaskKeys = new Set<string>();
  for (const [, value] of imageObjects) {
    const smaskRef = getReferenceKey((value as PdfObject).stream?.dict['/SMask']);
    if (smaskRef) {
      smaskKeys.add(smaskRef);
    }
  }

  let imagesDownsampled = 0;
  let imagesGrayscaled = 0;
  let imagesRecompressed = 0;
  let imagesSkipped = 0;
  const skipReasons: Record<string, number> = {};
  const recordSkip = (reason: string) => {
    imagesSkipped += 1;
    skipReasons[reason] = (skipReasons[reason] ?? 0) + 1;
  };
  let processed = 0;

  for (const [key, objectValue] of imageObjects) {
    const isSoftMask = smaskKeys.has(key);
    const image = objectValue as PdfObject;
    const stream = image.stream;
    const dimensions = stream ? readDimensions(stream.dict) : undefined;
    if (!stream || !dimensions) {
      recordSkip('InvalidDims');
      processed += 1;
      onProgress?.(imageObjects.length === 0 ? 100 : (processed / imageObjects.length) * 100);
      continue;
    }

    const imagePlacements = scan.placements.get(key);
    const hasPlacement = Boolean(imagePlacements && imagePlacements.length > 0);
    const target = hasPlacement && !scan.scanFailed
      ? targetDimensions(dimensions, imagePlacements!, targetDpi)
      : { width: dimensions.width, height: dimensions.height };

    const isResized = target.width !== dimensions.width || target.height !== dimensions.height;
    const canQuality = requestedJpegQuality !== undefined && !isSoftMask;
    const canGrayscale = grayscale && !isSoftMask;

    if (!isResized && !canQuality && !canGrayscale) {
      if (!hasPlacement) {
        recordSkip('NoPlacement');
      }
      processed += 1;
      onProgress?.(imageObjects.length === 0 ? 100 : (processed / imageObjects.length) * 100);
      continue;
    }

    const outcome = await processImage(
      image,
      objects,
      dimensions,
      target,
      grayscale,
      requestedJpegQuality,
      isSoftMask,
    );
    if (outcome.modified) {
      if (outcome.resized) {
        imagesDownsampled += 1;
      }
      if (outcome.grayscaled) {
        imagesGrayscaled += 1;
      }
      if (outcome.recompressed) {
        imagesRecompressed += 1;
      }
    } else if (outcome.skipReason) {
      recordSkip(outcome.skipReason);
    }
    processed += 1;
    onProgress?.(imageObjects.length === 0 ? 100 : (processed / imageObjects.length) * 100);
  }

  if (imagesDownsampled === 0 && imagesGrayscaled === 0 && imagesRecompressed === 0) {
    return {
      bytes: input,
      imagesDownsampled,
      imagesSkipped,
      imagesGrayscaled,
      imagesRecompressed,
      skipReasons,
    };
  }

  const updateResult = await qpdf.run(
    [
      '--suppress-recovery',
      '--object-streams=generate',
      '--compress-streams=y',
      '--recompress-flate',
      '--compression-level=9',
      '--json-input',
      JSON_NAME,
      OUTPUT_NAME,
    ],
    {
      files: {
        [JSON_NAME]: new TextEncoder().encode(JSON.stringify(document)),
      },
    },
  );
  if (updateResult.exitCode !== 0) {
    throw new CompressionError(
      'ENGINE_FAILED',
      `qpdf gagal menulis PDF dengan DPI baru: ${updateResult.stderr || updateResult.stdout}`,
    );
  }
  const output = updateResult.files[OUTPUT_NAME];
  if (!output) {
    throw new CompressionError('ENGINE_FAILED', 'qpdf tidak menghasilkan PDF setelah menurunkan DPI.');
  }
  onProgress?.(100);
  return {
    bytes: output,
    imagesDownsampled,
    imagesSkipped,
    imagesGrayscaled,
    imagesRecompressed,
    skipReasons,
  };
}
