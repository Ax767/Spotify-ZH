// Spotify-ZH for Loon. Only lyric text is sent to Google Translate.
(async function () {
  let deadline;
  try {
    const status = Number($response.status);
    if (status && (status < 200 || status >= 300)) {
      $done();
      return;
    }
    const payload = readLyrics($response.body);
    const lines = [...new Set(payload.words.filter((line) =>
      typeof line === "string" && /\p{L}/u.test(line) && !/[\r\n]/.test(line)
    ))];
    if (!lines.length) {
      $done();
      return;
    }

    const translations = new Map();
    const batches = [];
    let batch = [];
    let size = 0;
    for (const line of lines) {
      const length = encodeURIComponent(line).length;
      if (length > 1300) continue;
      if (batch.length && size + length + 3 > 1300) {
        batches.push(batch);
        batch = [];
        size = 0;
      }
      batch.push(line);
      size += length + 3;
    }
    if (batch.length) batches.push(batch);
    let nextBatch = 0;
    let expired = false;
    await Promise.race([
      Promise.all(Array.from({ length: Math.min(3, batches.length) }, async () => {
        while (!expired && nextBatch < batches.length) {
          const group = batches[nextBatch++];
          const result = await translate(group);
          if (expired || result.length !== group.length) continue;
          group.forEach((line, index) => {
            const chinese = result[index].trim();
            if (chinese && chinese !== line.trim() && /\p{Script=Han}/u.test(chinese)) {
              translations.set(line, chinese);
            }
          });
        }
      })),
      new Promise((resolve) => {
        deadline = setTimeout(() => {
          expired = true;
          resolve();
        }, 12000);
      }),
    ]);
    if (translations.size) {
      const headers = { ...$response.headers };
      for (const name of Object.keys(headers)) {
        if (/^(content-length|content-encoding|transfer-encoding|etag|content-md5|digest)$/i.test(name)) {
          delete headers[name];
        }
      }
      const body = payload.render((line) => translations.has(line)
        ? line + "\n" + translations.get(line)
        : line);
      $done({ headers, body });
      return;
    }
  } catch (_) {
    // A malformed response or unavailable translator leaves the lyrics intact.
  } finally {
    if (deadline !== undefined) clearTimeout(deadline);
  }
  $done();
})();

function translate(lines) {
  return new Promise((resolve) => {
    const query = encodeURIComponent(lines.join("\n"));
    $httpClient.get({
      url: "https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=zh-CN&dt=t&q=" + query,
      timeout: 6,
    }, (error, response, data) => {
      if (error || Number(response && (response.status || response.statusCode)) !== 200) {
        resolve([]);
        return;
      }
      try {
        const segments = JSON.parse(data)[0];
        resolve(segments.map((segment) => segment[0] || "").join("").split(/\r?\n/));
      } catch (_) {
        resolve([]);
      }
    });
  });
}

function readLyrics(body) {
  const bytes = body instanceof ArrayBuffer ? new Uint8Array(body) : body;
  const json = typeof bytes === "string" || (bytes instanceof Uint8Array &&
    bytes.find((byte) => ![9, 10, 13, 32].includes(byte)) === 123);
  if (json) {
    const data = JSON.parse(typeof bytes === "string" ? bytes : decodeUtf8(bytes));
    const lines = data.lyrics.lines;
    if (!Array.isArray(lines)) throw new Error("Missing lyric lines");
    return {
      words: lines.map((line) => line && line.words),
      render(merge) {
        for (const line of lines) {
          if (line && typeof line.words === "string") line.words = merge(line.words);
        }
        return encodeUtf8(JSON.stringify(data));
      },
    };
  }

  if (!(bytes instanceof Uint8Array)) throw new Error("Missing binary body");
  // Spotify's color-lyrics message nests lyrics (1), lines (2), and words (2).
  // Keep the original bytes of every field we do not modify.
  const root = readFields(bytes);
  const lyrics = root.find((field) => field.tag === 10);
  if (!lyrics) throw new Error("Missing lyrics");
  const fields = readFields(lyrics.value);
  const lines = fields.filter((field) => field.tag === 18).map((field) => {
    const parts = readFields(field.value);
    const words = parts.find((part) => part.tag === 18);
    return { field, parts, words, text: words ? decodeUtf8(words.value) : "" };
  });
  return {
    words: lines.map((line) => line.text),
    render(merge) {
      for (const { field, parts, words, text } of lines) {
        const merged = merge(text);
        if (!words || merged === text) continue;
        words.replacement = encodeUtf8(merged);
        field.replacement = writeFields(parts);
      }
      lyrics.replacement = writeFields(fields);
      return writeFields(root);
    },
  };
}

function readFields(bytes) {
  let position = 0;
  const fields = [];

  function readVarint() {
    let value = 0;
    for (let index = 0; index < 10 && position < bytes.length; index++) {
      const byte = bytes[position++];
      value += (byte & 127) * 128 ** index;
      if (byte < 128) return value;
    }
    throw new Error("Invalid varint");
  }

  while (position < bytes.length) {
    const start = position;
    const tag = readVarint();
    if (tag < 8 || tag > 0xffffffff) throw new Error("Invalid field tag");
    let value;
    switch (tag % 8) {
      case 0:
        readVarint();
        break;
      case 1:
        position += 8;
        break;
      case 2: {
        const length = readVarint();
        const end = position + length;
        value = bytes.subarray(position, end);
        position = end;
        break;
      }
      case 5:
        position += 4;
        break;
      default:
        throw new Error("Unsupported protobuf field");
    }
    if (position > bytes.length) throw new Error("Truncated protobuf field");
    fields.push({ tag, value, original: bytes.subarray(start, position) });
  }
  return fields;
}

function writeFields(fields) {
  const chunks = [];
  for (const field of fields) {
    if (field.replacement) {
      chunks.push(varint(field.tag), varint(field.replacement.length), field.replacement);
    } else {
      chunks.push(field.original);
    }
  }
  const result = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

function varint(value) {
  const bytes = [];
  while (value >= 128) {
    bytes.push(value % 128 + 128);
    value = Math.floor(value / 128);
  }
  bytes.push(value);
  return bytes;
}

function decodeUtf8(bytes) {
  if (typeof TextDecoder === "function") return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  return decodeURIComponent(Array.from(bytes, (byte) => "%" + byte.toString(16).padStart(2, "0")).join(""));
}

function encodeUtf8(text) {
  if (typeof TextEncoder === "function") return new TextEncoder().encode(text);
  const encoded = encodeURIComponent(text);
  const bytes = [];
  for (let index = 0; index < encoded.length; index++) {
    if (encoded[index] === "%") {
      bytes.push(parseInt(encoded.slice(index + 1, index + 3), 16));
      index += 2;
    } else {
      bytes.push(encoded.charCodeAt(index));
    }
  }
  return Uint8Array.from(bytes);
}
