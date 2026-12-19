/** Self-contained worker program. Dependency internals are pinned and allocation-guarded before parsing. */
export const pdfEngine = String.raw`
const { parentPort, workerData } = require('node:worker_threads');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { dirname, resolve } = require('node:path');
const moduleFile = require.resolve(workerData.module);
const localRequire = createRequire(moduleFile);
const lib = require(moduleFile);
const { PDFDocument, PDFDict, PDFArray, PDFRef, PDFName, PDFNumber, PDFHexString, PDFRawStream, PDFInvalidObject,
  EncryptedPDFError, PDFParsingError, NumberParsingError, UnexpectedObjectTypeError, CorruptPageTreeError,
  PDFArrayIsNotRectangleError, decodePDFRawStream } = lib;
class InvalidMaterial extends Error {}
const fail = () => { throw new InvalidMaterial('Invalid or unsupported PDF'); };
const isMaterialError = error => error instanceof InvalidMaterial || error instanceof EncryptedPDFError ||
  error instanceof PDFParsingError || error instanceof NumberParsingError || error instanceof UnexpectedObjectTypeError ||
  error instanceof CorruptPageTreeError || error instanceof PDFArrayIsNotRectangleError;
const limits = Object.freeze({ objects: 50000, steps: 500000, depth: 64 });
let parseState, objects = 0, tableSlots = 0;
const budgetFail = reason => {
  if (parseState) parseState.failed = true;
  throw new InvalidMaterial(reason);
};
// A parser warning signals repair/recovery, not a fully validated source.
console.warn = fail;
// pdf-lib's decoders (including object/xref streams) all grow via this method.
// Bound before allocation, including rounded capacity; count allocation churn across the whole work unit.
const DecodeStream = localRequire('./core/streams/DecodeStream.js').default;
const ensure = DecodeStream.prototype.ensureBuffer;
let allocations = 0;
DecodeStream.prototype.ensureBuffer = function(requested) {
  if (!Number.isSafeInteger(requested) || requested < 0 || requested > 16 * 1024 * 1024) fail();
  if (requested > this.buffer.length) {
    let capacity = this.minBufferLength;
    while (capacity < requested) capacity *= 2;
    allocations += capacity;
    if (capacity > 16 * 1024 * 1024 || allocations > 128 * 1024 * 1024) fail();
  }
  return ensure.call(this, requested);
};
// The pinned Flate decoder reports malformed headers and blocks as plain Errors.
// Read the exact metadata file beside the loaded CJS entry's directory. Node
// module resolution could substitute package.json.json if package.json is missing.
const verifiedFlateMessages = (() => {
  try {
    const pkg = JSON.parse(readFileSync(resolve(dirname(moduleFile), '..', 'package.json'), 'utf8'));
    return pkg.name === 'pdf-lib' && pkg.version === '1.17.1';
  } catch { return false; }
})();
const flateHeaderError = /^(?:Invalid header|Unknown compression method|Bad FCHECK|FDICT bit set) in flate stream: -?\d{1,3}, -?\d{1,3}$/;
const flateBlockErrors = new Set(['Bad block header in flate stream', 'Bad uncompressed block length in flate stream',
  'Unknown block type in flate stream', 'Bad encoding in flate stream']);
function decodeAtPdfLibBoundary(decode) {
  try { return decode(); }
  catch (error) {
    if (verifiedFlateMessages && error instanceof Error && Object.getPrototypeOf(error) === Error.prototype &&
        (flateHeaderError.test(error.message) || flateBlockErrors.has(error.message))) fail();
    throw error;
  }
}
// Object and xref streams decode inside pdf-lib, before the ordinary stream walk.
const ByteStream = localRequire('./core/parser/ByteStream.js').default;
const fromPDFRawStream = ByteStream.fromPDFRawStream;
ByteStream.fromPDFRawStream = function(stream) {
  return decodeAtPdfLibBoundary(() => fromPDFRawStream.call(this, stream));
};
const key = name => PDFName.of(name);
const openActionKey = key('OpenAction');
// pdf-lib silently recovers a missing/dangling trailer Root and discards ObjStm/XRef
// stream containers after parsing. Reject recovery and retain those containers for the
// same length/external-stream/filter checks as ordinary content streams.
const PDFParser = localRequire('./core/parser/PDFParser.js').default;
const { Keywords } = localRequire('./core/syntax/Keywords.js');
const { IsWhitespace } = localRequire('./core/syntax/Whitespace.js');
const { IsDelimiter } = localRequire('./core/syntax/Delimiters.js');
const isTokenBoundary = byte => byte === undefined || IsWhitespace[byte] || IsDelimiter[byte];
const boundedKeywords = new Set([Keywords.obj, Keywords.endobj, Keywords.xref, Keywords.trailer, Keywords.startxref,
  Keywords.true, Keywords.false, Keywords.null]);
const streamStarts = new Set([Keywords.streamEOF1, Keywords.streamEOF2, Keywords.streamEOF3, Keywords.streamEOF4]);
const streamEnds = new Set([Keywords.endstream, Keywords.EOF1endstream, Keywords.EOF2endstream, Keywords.EOF3endstream]);
const matchKeyword = PDFParser.prototype.matchKeyword;
PDFParser.prototype.matchKeyword = function(keyword) {
  const start = this.bytes.offset(), matched = matchKeyword.call(this, keyword);
  // pdf-lib accepts prefixes such as endobjxref and 0obj. Capture the mismatch
  // for the exception only; do not change what the ordinary parser consumes.
  if (matched && !parseState.ambiguous) {
    if (boundedKeywords.has(keyword)) {
      if (!isTokenBoundary(this.bytes.peekAt(start - 1)) || !isTokenBoundary(this.bytes.peek())) parseState.ambiguous = true;
    } else if (keyword === Keywords.stream || (streamStarts.has(keyword) && !isTokenBoundary(this.bytes.peekAt(start - 1))) ||
               (streamEnds.has(keyword) && !isTokenBoundary(this.bytes.peek()))) parseState.ambiguous = true;
  }
  return matched;
};
PDFParser.prototype.maybeRecoverRoot = function() {
  const root = this.context.lookup(this.context.trailerInfo.Root);
  if (!(root instanceof PDFDict) || root.lookup(key('Type')) !== key('Catalog')) fail();
};
const parsedStreams = new WeakMap();
const PDFObjectParser = localRequire('./core/parser/PDFObjectParser.js').default;
// load() owns one sequential parse session, including trailer dictionaries and ObjStm
// parsers sharing its context. Count operations before dispatch and direct containment
// before recursive container parsing; references are terminal syntax, not nesting.
const parseObject = PDFObjectParser.prototype.parseObject;
PDFObjectParser.prototype.parseObject = function() {
  if (!parseState || parseState.failed) fail();
  if (++parseState.calls > limits.steps) budgetFail('PARSE_STEPS');
  if (parseState.depth > limits.depth) budgetFail('PARSE_DEPTH');
  const keys = parseState.keys;
  parseState.keys = undefined; // A name read through parseObject is a value, not a dictionary key.
  try { return parseObject.call(this); } finally { parseState.keys = keys; }
};
const parseName = PDFObjectParser.prototype.parseName;
PDFObjectParser.prototype.parseName = function() {
  const start = this.bytes.offset(), keys = parseState.keys;
  let name = parseName.call(this);
  // The pinned name decoder only understands uppercase hex. Normalize standard
  // lowercase escapes too, so an alternate spelling cannot hide a forbidden key.
  if (name.asString().includes('#23')) {
    const raw = Buffer.from(this.bytes.slice(start + 1, this.bytes.offset())).toString('latin1');
    const normalized = raw.replace(/#[0-9a-fA-F]{2}/g, token => token.toUpperCase());
    if (raw !== normalized) {
      parseState.ambiguous = true;
      if (keys && key(normalized) === openActionKey) name = openActionKey;
    }
    if (/#(?![0-9a-fA-F]{2})/.test(raw)) parseState.ambiguous = true;
  }
  if (name.asString().includes('#00')) parseState.ambiguous = true;
  if (keys) {
    if (name === openActionKey) parseState.openActions++;
    if (keys.has(name)) parseState.ambiguous = true;
    keys.add(name);
  }
  return name;
};
// A PDF comment through CR/LF is a separator, not a token in the reference.
const referenceSyntax = /^\d+(?:[\0\t\n\f\r ]|%[^\r\n]*[\r\n])+\d+(?:[\0\t\n\f\r ]|%[^\r\n]*[\r\n])+R$/;
const parseNumberOrRef = PDFObjectParser.prototype.parseNumberOrRef;
PDFObjectParser.prototype.parseNumberOrRef = function() {
  const start = this.bytes.offset(), value = parseNumberOrRef.call(this);
  // pdf-lib can coerce non-integer token spellings to the same interned ref.
  if (value instanceof PDFRef && !parseState.ambiguous) {
    const end = this.bytes.offset();
    if (end - start > 128 || !isTokenBoundary(this.bytes.peekAt(start - 1)) || !isTokenBoundary(this.bytes.peek()) ||
        !referenceSyntax.test(Buffer.from(this.bytes.slice(start, end)).toString('latin1'))) parseState.ambiguous = true;
  }
  return value;
};
for (const method of ['parseDict', 'parseArray']) {
  const original = PDFObjectParser.prototype[method];
  PDFObjectParser.prototype[method] = function() {
    if (!parseState || parseState.failed) fail();
    if (++parseState.calls > limits.steps) budgetFail('PARSE_STEPS');
    if (parseState.depth > limits.depth) budgetFail('PARSE_DEPTH');
    const keys = parseState.keys;
    if (method === 'parseDict') parseState.keys = new Set();
    parseState.depth++;
    try {
      const value = original.call(this);
      if (method === 'parseDict') parseState.lastDict = value;
      return value;
    } finally { parseState.depth--; parseState.keys = keys; }
  };
}
// pdf-lib scans sequentially and can overwrite definitions or ignore xref offsets.
// Record provenance during that same bounded parse. Only the OpenAction exception
// requires a single, internally consistent classic xref/trailer (no repair or revision guessing).
const indirect = PDFParser.prototype.parseIndirectObject;
PDFParser.prototype.parseIndirectObject = async function() {
  const start = this.bytes.offset();
  const ref = await indirect.call(this).catch(error => {
    // Preserve the actual type before pdf-lib replaces it with an untyped parse error.
    parseState.indirectFailure = error; throw error;
  });
  const end = this.bytes.offset();
  if (parseState.offsets.size >= limits.objects || parseState.offsets.has(ref.objectNumber) ||
      !Number.isSafeInteger(ref.objectNumber) || ref.objectNumber < 1 || ref.generationNumber > 65535 ||
      Buffer.from(this.bytes.slice(end - 6, end)).toString('ascii') !== 'endobj') parseState.ambiguous = true;
  else parseState.offsets.set(ref.objectNumber, { ref, start });
  return ref;
};
for (const method of ['skipJibberish', 'skipBinaryHeaderComment']) {
  const original = PDFParser.prototype[method];
  PDFParser.prototype[method] = function() {
    this.skipWhitespaceAndComments();
    const start = this.bytes.offset();
    original.call(this);
    if (this.bytes.offset() !== start) parseState.ambiguous = true;
  };
}
const parseXref = PDFParser.prototype.maybeParseCrossRefSection;
PDFParser.prototype.maybeParseCrossRefSection = function() {
  this.skipWhitespaceAndComments();
  const start = this.bytes.offset(), section = parseXref.call(this);
  if (section) {
    if (parseState.xref || parseState.trailer || parseState.eof) parseState.ambiguous = true;
    parseState.xref = { start, end: this.bytes.offset() };
  }
  return section;
};
const parseTrailerDict = PDFParser.prototype.maybeParseTrailerDict;
PDFParser.prototype.maybeParseTrailerDict = function() {
  const previous = parseState.lastDict;
  parseTrailerDict.call(this);
  if (parseState.lastDict !== previous) {
    if (!parseState.xref || parseState.trailer || parseState.eof) parseState.ambiguous = true;
    parseState.trailer = parseState.lastDict;
  }
};
const parseTrailer = PDFParser.prototype.maybeParseTrailer;
PDFParser.prototype.maybeParseTrailer = function() {
  this.skipWhitespaceAndComments();
  const start = this.bytes.offset(), trailer = parseTrailer.call(this);
  if (trailer) {
    const length = parseState.end - start;
    if (!parseState.trailer || parseState.eof || !this.bytes.done() || length < 0 || length > 128 ||
        !/^startxref[\t\r\n ]+\d+[\t\r\n ]+%%EOF$/.test(Buffer.from(this.bytes.slice(start, parseState.end)).toString('latin1'))) parseState.ambiguous = true;
    parseState.eof = trailer;
  }
  return trailer;
};
function retainParsed(value) {
  if (!parseState || parseState.failed) fail();
  if (!parseState.retained.has(value)) {
    if (objects >= limits.objects) budgetFail('PARSE_OBJECTS');
    objects++;
    parseState.retained.add(value);
  }
}
// Bound both object identity retention and table slots (shared scalar singletons
// must not make a large reference table free). Check before growing either collection.
const PDFContext = localRequire('./core/PDFContext.js').default;
const assign = PDFContext.prototype.assign;
PDFContext.prototype.assign = function(ref, value) {
  if (parseState) {
    if (!this.indirectObjects.has(ref)) {
      if (tableSlots >= limits.objects) budgetFail('PARSE_TABLE');
      tableSlots++;
    }
    retainParsed(value);
  }
  return assign.call(this, ref, value);
};
const parseDictOrStream = PDFObjectParser.prototype.parseDictOrStream;
PDFObjectParser.prototype.parseDictOrStream = function() {
  const value = parseDictOrStream.call(this);
  if (value instanceof PDFRawStream) {
    retainParsed(value);
    const streams = parsedStreams.get(this.context) || [];
    streams.push(value); parsedStreams.set(this.context,streams);
  }
  return value;
};
// ObjStm builds its offset table before calling parseObject. Bound that allocation
// too, and keep a budget failure latched even if the outer parser attempts recovery.
const PDFObjectStreamParser = localRequire('./core/parser/PDFObjectStreamParser.js').default;
const parseOffsets = PDFObjectStreamParser.prototype.parseOffsetsAndObjectNumbers;
PDFObjectStreamParser.prototype.parseOffsetsAndObjectNumbers = function() {
  if (!Number.isSafeInteger(this.objectCount) || this.objectCount < 0 || this.objectCount > limits.objects) budgetFail('PARSE_OBJSTM_TABLE');
  return parseOffsets.call(this);
};
// XRef streams also allocate entry tables without parseObject dispatch. Charge
// their declared entries before allocation; pinned decoder integers are 32-bit.
const PDFXRefStreamParser = localRequire('./core/parser/PDFXRefStreamParser.js').default;
const parseEntries = PDFXRefStreamParser.prototype.parseEntries;
PDFXRefStreamParser.prototype.parseEntries = function() {
  let count = 0;
  for (const { firstObjectNumber, length } of this.subsections) {
    if (!Number.isSafeInteger(firstObjectNumber) || firstObjectNumber < 0 || !Number.isSafeInteger(length) || length < 0) fail();
    count += length;
    if (count > limits.steps) budgetFail('PARSE_XREF_TABLE');
  }
  if (this.byteWidths.length !== 3 || this.byteWidths.some(n => !Number.isInteger(n) || n < 0 || n > 4)) fail();
  if (!parseState || parseState.failed) fail();
  parseState.calls += count;
  if (parseState.calls > limits.steps) budgetFail('PARSE_STEPS');
  return parseEntries.call(this);
};
const PDFCrossRefSection = localRequire('./core/document/PDFCrossRefSection.js').default;
for (const method of ['addEntry', 'addDeletedEntry']) {
  const original = PDFCrossRefSection.prototype[method];
  PDFCrossRefSection.prototype[method] = function(...args) {
    // The writer uses this class too, outside the parser's scoped session.
    if (parseState) {
      if (parseState.failed) fail();
      if (++parseState.calls > limits.steps) budgetFail('PARSE_STEPS');
    }
    return original.apply(this, args);
  };
}
let decoded = 0, copiedStreamBytes = 0, serializedBytes = 0;
const cloneStream = PDFRawStream.prototype.clone;
PDFRawStream.prototype.clone = function(context) {
  copiedStreamBytes += this.contents.length;
  if (copiedStreamBytes > 128 * 1024 * 1024) fail();
  return cloneStream.call(this,context);
};
// Guard output allocation in the pinned writer, not only after a potentially huge save().
const PDFWriter = localRequire('./core/writers/PDFWriter.js').default;
const computeBufferSize = PDFWriter.prototype.computeBufferSize;
PDFWriter.prototype.computeBufferSize = async function() {
  const result = await computeBufferSize.call(this);
  serializedBytes += result.size;
  if (!Number.isSafeInteger(result.size) || result.size >= 50000000 || serializedBytes > 100000000) fail();
  return result;
};
function checkOpenAction(doc, destination, pages, entries, layout) {
  if (!(destination instanceof PDFArray) || destination.size() !== 2 || destination.get(1) !== key('Fit')) fail();
  const target = destination.get(0);
  if (!(target instanceof PDFRef) || !pages.some(p => p.ref === target && doc.context.lookup(target) === p.node)) fail();
  const { ambiguous, xref, trailer, eof, offsets } = layout;
  if (ambiguous || !xref || !trailer || !eof || Number(eof.lastXRefOffset) !== xref.start || offsets.size !== entries.length) fail();
  if (trailer.keys().some(k => !['/Size','/Root','/Info','/ID'].includes(String(k)))) fail();
  const root = trailer.get(key('Root')), size = trailer.get(key('Size'));
  const info = trailer.get(key('Info'), true), id = trailer.get(key('ID'), true);
  if (!(root instanceof PDFRef) || doc.context.lookup(root) !== doc.catalog || doc.catalog.get(key('Type')) !== key('Catalog') ||
      !(size instanceof PDFNumber) || !Number.isSafeInteger(size.asNumber()) ||
      (info !== undefined && (!(info instanceof PDFRef) || !(doc.context.lookup(info) instanceof PDFDict))) ||
      (id !== undefined && (!(id instanceof PDFArray) || id.size() !== 2 || !(id.get(0) instanceof PDFHexString) || !(id.get(1) instanceof PDFHexString)))) fail();
  // The dependency ignores classic subsection counts. Verify the actual table
  // syntax and compare every in-use entry to the parsed object at that byte offset.
  if (xref.end - xref.start > 32 * limits.steps) fail();
  const table = Buffer.from(layout.bytes.buffer, layout.bytes.byteOffset + xref.start, xref.end - xref.start).toString('latin1');
  const header = /^xref[\t ]*(?:\r\n|\r|\n)/.exec(table);
  if (!header) fail();
  const whitespace = /[\t\r\n\f ]*/y;
  const subsection = /(\d+)[\t ]+(\d+)[\t ]*(?:\r\n|\r|\n)/y;
  const entry = /(\d{10}) (\d{5}) ([nf])[\t ]*(?:\r\n|\r|\n)/y;
  let next = header[0].length, previous = -1, used = 0, scanned = 0, reservedZero = false;
  while (next < table.length) {
    // Separators like the writer's blank line before trailer don't change any index.
    whitespace.lastIndex = next;
    whitespace.exec(table);
    next = whitespace.lastIndex;
    if (next === table.length) break;
    subsection.lastIndex = next;
    const range = subsection.exec(table);
    if (!range) fail();
    const start = Number(range[1]), count = Number(range[2]);
    if (!Number.isSafeInteger(start) || start <= previous || !Number.isSafeInteger(count) || count < 1 ||
        start + count > size.asNumber() || (scanned += count) > limits.steps) fail();
    entry.lastIndex = subsection.lastIndex;
    for (let n = start; n < start + count; n++) {
      const row = entry.exec(table), object = offsets.get(n);
      if (!row || Number(row[2]) > 65535) fail();
      if (n === 0) {
        if (row[3] !== 'f' || row[2] !== '65535') fail();
        reservedZero = true;
      }
      if (row[3] === 'f') { if (object) fail(); }
      else {
        if (!object || object.ref.generationNumber !== Number(row[2]) || object.start !== Number(row[1]) || object.start >= xref.start) fail();
        used++;
      }
    }
    previous = start + count - 1;
    next = entry.lastIndex;
  }
  if (!reservedZero || used !== offsets.size || entries.some(([ref]) => offsets.get(ref.objectNumber)?.ref !== ref)) fail();
}
function validate(doc, editing, layout) {
  if (doc.isEncrypted || doc.context.trailerInfo.Encrypt) fail();
  const entries = doc.context.enumerateIndirectObjects(), streams = parsedStreams.get(doc.context) || [];
  // Entries and retained stream roots are already bounded before parser retention.
  const forbiddenKeys = ['/JavaScript','/JS','/AA','/OpenAction','/XFA','/RichMedia','/EmbeddedFiles'];
  const openAction = editing ? undefined : doc.catalog.get(openActionKey, true);
  // Do not silently lose a parsed key through a duplicate dictionary entry,
  // overwritten object, discarded stream container or trailer.
  if (layout.openActions && (openAction === undefined || layout.openActions !== 1)) fail();
  const decodedStreams = new Set();
  function checkStream(value) {
    const length = value.dict.lookup(key('Length'));
    if (!(length instanceof PDFNumber) || length.asNumber() !== value.contents.length) fail();
    if (['F','FFilter','FDecodeParms'].some(name=>value.dict.has(key(name)))) fail();
    const filter = value.dict.lookup(key('Filter'));
    const filters = filter instanceof PDFArray ? filter.asArray() : filter ? [filter] : [];
    if (filters.some(f => !['/FlateDecode', '/DCTDecode'].includes(String(f)))) fail();
    // DCT image bytes are retained verbatim, not rasterized or decompressed here.
    if (!decodedStreams.has(value) && !filters.some(f => String(f) === '/DCTDecode')) {
      const bytes = decodeAtPdfLibBoundary(() => decodePDFRawStream(value).decode()); decoded += bytes.length;
      if (bytes.length > 16 * 1024 * 1024 || decoded > 128 * 1024 * 1024) fail();
      decodedStreams.add(value);
    }
  }
  let visited = 0;
  const seen = new Set();
  function walk(value, depth) {
    if (++visited > limits.steps || depth > limits.depth) fail();
    if (value instanceof PDFRef) { const resolved = doc.context.lookup(value); if (!resolved) fail(); return walk(resolved, depth + 1); }
    if (!value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    if (value instanceof PDFInvalidObject || (value instanceof PDFNumber && !Number.isFinite(value.asNumber()))) fail();
    if (value instanceof PDFRawStream) {
      checkStream(value);
      walk(value.dict, depth + 1);
    } else if (value instanceof PDFDict) {
      for (const [k,v] of value.entries()) {
        if (forbiddenKeys.includes(String(k))) fail();
        walk(v, depth + 1);
      }
    } else if (value instanceof PDFArray) for (const child of value.asArray()) walk(child, depth + 1);
  }
  if (editing) {
    // Editing and pageHash retain their independent recursive graph boundary.
    for (const [,value] of entries) walk(value, 0);
    for (const stream of streams) walk(stream, 0);
  } else {
    // Every indirect object is a root, including unreachable objects and discarded
    // stream containers. Verify each reference in O(1); its target is scanned at its
    // own root. Ref-only aliases are unsupported (pdf-lib lookup is single-hop).
    // Iterator frames bound pending work by direct depth, not container width.
    const roots = new Set();
    function scan(root) {
      if (roots.has(root)) return;
      if (root instanceof PDFRef) fail();
      roots.add(root);
      const stack = [{ value: root, depth: 0 }];
      while (stack.length) {
        const frame = stack[stack.length - 1];
        if (frame.children) {
          const next = frame.children.next();
          if (next.done) { stack.pop(); continue; }
          if (frame.depth >= limits.depth) budgetFail('SCAN_DEPTH');
          stack.push({ value: next.value, depth: frame.depth + 1 });
          continue;
        }
        const { value, depth } = frame;
        if (++visited > limits.steps) budgetFail('SCAN_STEPS');
        if (depth > limits.depth) budgetFail('SCAN_DEPTH');
        if (value instanceof PDFRef) {
          const target = doc.context.lookup(value);
          if (!target || target instanceof PDFRef) fail();
        } else if (value instanceof PDFInvalidObject || (value instanceof PDFNumber && !Number.isFinite(value.asNumber()))) fail();
        else if (value instanceof PDFRawStream || value instanceof PDFDict) {
          if (value instanceof PDFRawStream) checkStream(value);
          // A stream's dictionary is its syntax container, not another nesting level.
          const dict = value instanceof PDFRawStream ? value.dict : value;
          // A single catalog makes the exception independent of root recovery or
          // alternative catalog selection, even for dictionaries off the page graph.
          if (openAction !== undefined && dict !== doc.catalog && dict.lookup(key('Type')) === key('Catalog')) fail();
          frame.children = (function*() {
            // Pinned Map iterator avoids allocating a full entries array before budgeting.
            for (const [k,v] of dict.dict) {
              if (forbiddenKeys.includes(String(k)) && !(value === doc.catalog && k === openActionKey)) fail();
              yield v;
            }
          })();
          continue;
        } else if (value instanceof PDFArray) {
          frame.children = (function*() { for (let i=0; i<value.size(); i++) yield value.get(i); })();
          continue;
        }
        stack.pop();
      }
    }
    for (const [,value] of entries) scan(value);
    for (const stream of streams) scan(stream);
  }
  parsedStreams.delete(doc.context);
  if (editing) {
    // Page copying cannot preserve document-level interactive/optional-content structure.
    for (const k of doc.catalog.keys()) if (!['/Type','/Pages','/Metadata','/Version'].includes(String(k))) fail();
  }
  const treeSeen = new Set(), leaves = [];
  function tree(node, parent, depth) {
    if (depth > 32 || !(node instanceof PDFDict) || treeSeen.has(node)) fail();
    treeSeen.add(node);
    if (!parent && node.has(key('Parent'))) fail();
    if (parent && doc.context.lookup(node.get(key('Parent'))) !== parent) fail();
    const type = String(node.get(key('Type')));
    if (type === '/Page') { if (node.has(key('Kids'))) fail(); leaves.push(node); return 1; }
    if (type !== '/Pages') fail();
    const kids = node.lookup(key('Kids')), count = node.lookup(key('Count'));
    if (!(kids instanceof PDFArray) || !(count instanceof PDFNumber) || kids.size() < 1 || kids.size() > 512) fail();
    let total = 0;
    for (const child of kids.asArray()) { if (!(child instanceof PDFRef)) fail(); total += tree(doc.context.lookup(child), node, depth + 1); if (total > 512) fail(); }
    if (count.asNumber() !== total) fail();
    return total;
  }
  const count = tree(doc.catalog.lookup(key('Pages')), undefined, 0);
  if (!count || count > 512) fail();
  if (entries.filter(([,v]) => v instanceof PDFDict && String(v.get(key('Type'))) === '/Page').length !== count) fail();
  const pages = doc.getPages();
  if (pages.length !== count || pages.some((p,i) => p.node !== leaves[i])) fail();
  for (const p of pages) {
    const box = p.getMediaBox();
    if (![box.x,box.y,box.width,box.height].every(Number.isFinite) || box.width <= 0 || box.height <= 0) fail();
    if (editing && p.node.has(key('Annots'))) fail();
    const contents = p.node.Contents();
    if (contents && !(contents instanceof PDFRawStream) && !(contents instanceof PDFArray)) fail();
    if (contents instanceof PDFArray && contents.asArray().some(v => !(doc.context.lookup(v) instanceof PDFRawStream))) fail();
  }
  if (openAction !== undefined) checkOpenAction(doc, openAction, pages, entries, layout);
  return count;
}
// Canonical page graph fingerprint resolves references and inherited page attributes.
// Dictionary ordering and object numbers are immaterial; stream bytes and graph structure must survive copying.
function pageHash(doc, page) {
  const hash = createHash('sha256'), seen = new Map(); let nodes = 0;
  // Length-frame every token and close containers: key A + number 11 must not
  // collide with key A1 + number 1, nor [[1],2] with [[1,2]]. Raw streams carry
  // their own byte length and are hashed without allocating an encoded copy.
  const token = value => { const text = String(value); hash.update(Buffer.byteLength(text)+':'); hash.update(text); };
  function emit(value, depth) {
    if (++nodes > 500000 || depth > 64) fail();
    if (value instanceof PDFRef) return emit(doc.context.lookup(value), depth + 1);
    if (!value) { token('undefined'); return; }
    if (value instanceof PDFDict || value instanceof PDFArray || value instanceof PDFRawStream) {
      if (seen.has(value)) { token('ref'); token(seen.get(value)); return; }
      seen.set(value, seen.size);
      if (value instanceof PDFRawStream) { token('stream'); emit(value.dict,depth+1); token(value.contents.length); hash.update(value.contents); token('end-stream'); }
      else if (value instanceof PDFArray) { token('array'); for (const child of value.asArray()) emit(child,depth+1); token('end-array'); }
      else { token('dict'); for (const [k,v] of value.entries().sort((a,b)=>String(a[0]).localeCompare(String(b[0]),'en'))) { token(k); emit(v,depth+1); } token('end-dict'); }
    } else { token('scalar'); token(value); }
  }
  // Match pdf-lib copyPages' explicit materialization of inherited Resources/MediaBox/CropBox/Rotate.
  const normalized = page.node.clone();
  normalized.delete(key('Parent'));
  for (const name of ['Resources','MediaBox','CropBox','Rotate']) {
    const value = page.node.getInheritableAttribute(key(name));
    if (value) normalized.set(key(name),value);
  }
  emit(normalized,0); return hash.digest('hex');
}
async function load(bytes, editing) {
  let end = bytes.length;
  while (end && [0,9,10,12,13,32].includes(bytes[end-1])) end--;
  if (bytes.length >= 50000000 || Buffer.from(bytes.subarray(0,5)).toString() !== '%PDF-' || Buffer.from(bytes.subarray(end-5,end)).toString() !== '%%EOF') fail();
  let doc;
  if (parseState) fail();
  const layout = parseState = { calls: 0, depth: 0, retained: new Set(), failed: false, openActions: 0, offsets: new Map(), bytes, end };
  try {
    doc = await PDFDocument.load(bytes, { ignoreEncryption: false, throwOnInvalidObject: true, updateMetadata: false, capNumbers: false });
    if (parseState.failed) fail();
  } catch (error) {
    if (parseState.failed) fail();
    throw parseState.indirectFailure ?? error;
  } finally { parseState = undefined; }
  const count = validate(doc, editing, layout); return { doc, count };
}
(async () => {
  const request = workerData.request, editing = request.mode !== 'inspect';
  const sources = [];
  let total = 0, pages = 0;
  for (const bytes of request.sources) {
    total += bytes.length; if (total > 100000000) fail();
    const source = await load(bytes, editing); pages += source.count; if (pages > 512) fail(); sources.push(source);
  }
  if (request.mode === 'inspect') return { counts: sources.map(s => s.count), outputs: [] };
  if (request.mode !== 'merge') {
    const count = sources[0].count;
    const seen = new Set();
    for (const selection of request.selections) {
      for (const page of selection) {
        if (!Number.isInteger(page) || page < 1 || page > count || seen.has(page)) return { invalidRequest: true };
        seen.add(page);
      }
    }
    if (request.mode === 'split' && seen.size !== count) return { invalidRequest: true };
  }
  const selections = request.mode === 'merge' ? [sources.flatMap((s,source) => Array.from({length:s.count},(_,page)=>({source,page})))]
    : request.selections.map(selection => selection.map(page => ({source:0,page:page-1})));
  const outputs = []; let outputBytes = 0;
  for (const selection of selections) {
    const doc = await PDFDocument.create({ updateMetadata: false });
    const hashes = [];
    for (const {source,page} of selection) {
      const original = sources[source].doc;
      hashes.push(pageHash(original,original.getPage(page)));
      const [copied] = await doc.copyPages(original,[page]); doc.addPage(copied);
    }
    const bytes = await doc.save({ useObjectStreams: false, addDefaultPage: false, updateFieldAppearances: false });
    outputBytes += bytes.length; if (bytes.length >= 50000000 || outputBytes > 100000000) fail();
    const checked = await load(bytes,true);
    if (checked.count !== selection.length || checked.doc.getPages().some((p,i)=>pageHash(checked.doc,p)!==hashes[i])) fail();
    outputs.push(bytes);
  }
  return { counts: sources.map(s=>s.count), outputs };
})().then(result => parentPort.postMessage(result), error => parentPort.postMessage({ failed: true, material: isMaterialError(error) }));
`;
