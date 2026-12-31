'use strict';

var CleanCSS = require('clean-css');
var decode = require('he').decode;
var HTMLParser = require('./htmlparser').HTMLParser;
var RelateUrl = require('relateurl');
var TokenChain = require('./tokenchain');
var Terser = require('terser');
var utils = require('./utils');

// Patterns that need a run to end somewhere (`/\s+$/`, `/(\xA0+)[^\xA0]+/g`) try every position
// of a run that doesn't end there, which takes quadratic time, so such ends are found by loops,
// or by patterns that start at what ends the run

function isAsciiWhitespace(code) {
  return code === 32 || code === 10 || code === 13 || code === 9 || code === 12;
}

function isWhitespaceOrNbsp(code) {
  return isAsciiWhitespace(code) || code === 160;
}

// Where the run of trailing characters that `takes` takes starts
function trailingRunStart(str, takes) {
  var end = str.length;
  while (end > 0 && takes(str.charCodeAt(end - 1))) {
    end--;
  }
  return end;
}

var RE_SPACE_CHAR = /\s/;

// What `\s` matches
function isSpace(code) {
  return RE_SPACE_CHAR.test(String.fromCharCode(code));
}

// `str` without the whitespace `\s` matches at the end (as `str.replace(/\s+$/, '')`)
function trimSpaceEnd(str) {
  return str.slice(0, trailingRunStart(str, isSpace));
}

function trimWhitespace(str) {
  if (!str) {
    return str;
  }
  str = str.replace(/^[ \n\r\t\f]+/, '');
  return str.slice(0, trailingRunStart(str, isAsciiWhitespace));
}

// A run of whitespace and no-break spaces, where every run of other whitespace becomes a space
// (no-break spaces stay)
function collapseNbspRun(spaces) {
  return spaces.replace(/[^\xA0]+/g, ' ');
}

var RE_WS_CHAR = /[ \n\r\t\f\xA0]/;

// The whitespace a string ends in (walking back, as a pattern anchored at the end would try
// each position of a run that doesn't end there)
function trailingWhitespace(str) {
  var end = str.length;
  while (end && RE_WS_CHAR.test(str.charAt(end - 1))) {
    end--;
  }
  return str.slice(end);
}

function collapseWhitespaceAll(str) {
  // Non-breaking space is specifically handled inside the replacer function here:
  return str && str.replace(/[ \n\r\t\f\xA0]+/g, function(spaces) {
    return spaces === '\t' ? '\t' : collapseNbspRun(spaces);
  });
}

// Whether the run of ASCII whitespace from `start` to `end` holds a line break
function holdsLineBreak(str, start, end) {
  return /[\n\r]/.test(str.slice(start, end));
}

function collapseWhitespace(str, options, trimLeft, trimRight, collapseAll) {
  var lineBreakBefore = '', lineBreakAfter = '';

  if (options.preserveLineBreaks) {
    // Leading and trailing whitespace with a line break goes, for a line break
    var leadEnd = 0;
    while (leadEnd < str.length && isAsciiWhitespace(str.charCodeAt(leadEnd))) {
      leadEnd++;
    }
    if (holdsLineBreak(str, 0, leadEnd)) {
      lineBreakBefore = '\n';
      str = str.slice(leadEnd);
    }
    var trailStart = trailingRunStart(str, isAsciiWhitespace);
    if (holdsLineBreak(str, trailStart, str.length)) {
      lineBreakAfter = '\n';
      str = str.slice(0, trailStart);
    }
  }

  if (trimLeft) {
    // Non-breaking space is specifically handled inside the replacer function here:
    str = str.replace(/^[ \n\r\t\f\xA0]+/, function(spaces) {
      var conservative = !lineBreakBefore && options.conservativeCollapse;
      if (conservative && spaces === '\t') {
        return '\t';
      }
      return collapseNbspRun(spaces.replace(/^[^\xA0]+/, '')) || (conservative ? ' ' : '');
    });
  }

  if (trimRight) {
    var spacesStart = trailingRunStart(str, isWhitespaceOrNbsp);
    if (spacesStart < str.length) {
      var spaces = str.slice(spacesStart);
      var conservative = !lineBreakAfter && options.conservativeCollapse;
      var trimmed;
      if (conservative && spaces === '\t') {
        trimmed = '\t';
      }
      else {
        // Non-breaking space is specifically handled here: The run of other whitespace
        // after the last one goes
        trimmed = collapseNbspRun(spaces);
        if (spaces.charCodeAt(spaces.length - 1) !== 160) {
          trimmed = trimmed.slice(0, -1);
        }
        trimmed = trimmed || (conservative ? ' ' : '');
      }
      str = str.slice(0, spacesStart) + trimmed;
    }
  }

  if (collapseAll) {
    // strip non space whitespace then compress spaces to one
    str = collapseWhitespaceAll(str);
  }

  return lineBreakBefore + str + lineBreakAfter;
}

var createMapFromString = utils.createMapFromString;
// non-empty tags that will maintain whitespace around them
var inlineTags = createMapFromString('a,abbr,acronym,b,bdi,bdo,big,button,cite,code,del,dfn,em,font,i,ins,kbd,label,mark,math,nobr,object,q,rp,rt,rtc,ruby,s,samp,select,small,span,strike,strong,sub,sup,svg,textarea,time,tt,u,var');
// non-empty tags that will maintain whitespace within them
var inlineTextTags = createMapFromString('a,abbr,acronym,b,big,del,em,font,i,ins,kbd,mark,nobr,rp,s,samp,small,span,strike,strong,sub,sup,time,tt,u,var');
// self-closing tags that will maintain whitespace around them
var selfClosingInlineTags = createMapFromString('comment,img,input,wbr');

function collapseWhitespaceSmart(str, prevTag, nextTag, options) {
  var trimLeft = prevTag && !selfClosingInlineTags(prevTag);
  if (trimLeft && !options.collapseInlineTagWhitespace) {
    trimLeft = prevTag.charAt(0) === '/' ? !inlineTags(prevTag.slice(1)) : !inlineTextTags(prevTag);
  }
  var trimRight = nextTag && !selfClosingInlineTags(nextTag);
  if (trimRight && !options.collapseInlineTagWhitespace) {
    trimRight = nextTag.charAt(0) === '/' ? !inlineTextTags(nextTag.slice(1)) : !inlineTags(nextTag);
  }
  return collapseWhitespace(str, options, trimLeft, trimRight, prevTag && nextTag);
}

function isConditionalComment(text) {
  return /^\[if\s[^\]]+]|\[endif]$/.test(text);
}

function isIgnoredComment(text, options) {
  for (var i = 0, len = options.ignoreCustomComments.length; i < len; i++) {
    if (options.ignoreCustomComments[i].test(text)) {
      return true;
    }
  }
  return false;
}

function isEventAttribute(attrName, options) {
  var patterns = options.customEventAttributes;
  if (patterns) {
    for (var i = patterns.length; i--;) {
      if (patterns[i].test(attrName)) {
        return true;
      }
    }
    return false;
  }
  return /^on[a-z]{3,}$/.test(attrName);
}

function canRemoveAttributeQuotes(value) {
  // https://mathiasbynens.be/notes/unquoted-attribute-values
  return /^[^ \t\n\f\r"'`=<>]+$/.test(value);
}

function attributesInclude(attributes, attribute) {
  for (var i = attributes.length; i--;) {
    if (attributes[i].name.toLowerCase() === attribute) {
      return true;
    }
  }
  return false;
}

function isAttributeRedundant(tag, attrName, attrValue, attrs) {
  attrValue = attrValue ? trimWhitespace(attrValue.toLowerCase()) : '';

  return (
    tag === 'script' &&
    attrName === 'language' &&
    attrValue === 'javascript' ||

    tag === 'form' &&
    attrName === 'method' &&
    attrValue === 'get' ||

    tag === 'input' &&
    attrName === 'type' &&
    attrValue === 'text' ||

    tag === 'script' &&
    attrName === 'charset' &&
    !attributesInclude(attrs, 'src') ||

    tag === 'a' &&
    attrName === 'name' &&
    attributesInclude(attrs, 'id') ||

    tag === 'area' &&
    attrName === 'shape' &&
    attrValue === 'rect'
  );
}

// https://mathiasbynens.be/demo/javascript-mime-type
// https://developer.mozilla.org/en/docs/Web/HTML/Element/script#attr-type
var executableScriptsMimetypes = utils.createMap([
  'text/javascript',
  'text/ecmascript',
  'text/jscript',
  'application/javascript',
  'application/x-javascript',
  'application/ecmascript',
  'module'
]);

var keepScriptsMimetypes = utils.createMap([
  'module'
]);

function isScriptTypeAttribute(attrValue) {
  attrValue = trimWhitespace(attrValue.split(/;/, 2)[0]).toLowerCase();
  return attrValue === '' || executableScriptsMimetypes(attrValue);
}

function keepScriptTypeAttribute(attrValue) {
  attrValue = trimWhitespace(attrValue.split(/;/, 2)[0]).toLowerCase();
  return keepScriptsMimetypes(attrValue);
}

function isExecutableScript(tag, attrs) {
  if (tag !== 'script') {
    return false;
  }
  for (var i = 0, len = attrs.length; i < len; i++) {
    var attrName = attrs[i].name.toLowerCase();
    if (attrName === 'type') {
      return isScriptTypeAttribute(attrs[i].value);
    }
  }
  return true;
}

function isStyleLinkTypeAttribute(attrValue) {
  attrValue = trimWhitespace(attrValue).toLowerCase();
  return attrValue === '' || attrValue === 'text/css';
}

function isStyleSheet(tag, attrs) {
  if (tag !== 'style') {
    return false;
  }
  for (var i = 0, len = attrs.length; i < len; i++) {
    var attrName = attrs[i].name.toLowerCase();
    if (attrName === 'type') {
      return isStyleLinkTypeAttribute(attrs[i].value);
    }
  }
  return true;
}

var isSimpleBoolean = createMapFromString('allowfullscreen,async,autofocus,autoplay,checked,compact,controls,declare,default,defaultchecked,defaultmuted,defaultselected,defer,disabled,enabled,formnovalidate,hidden,indeterminate,inert,ismap,itemscope,loop,multiple,muted,nohref,noresize,noshade,novalidate,nowrap,open,pauseonexit,readonly,required,reversed,scoped,seamless,selected,sortable,truespeed,typemustmatch,visible');
var isBooleanValue = createMapFromString('true,false');

function isBooleanAttribute(attrName, attrValue) {
  return isSimpleBoolean(attrName) || attrName === 'draggable' && !isBooleanValue(attrValue);
}

function isUriTypeAttribute(attrName, tag) {
  return (
    /^(?:a|area|link|base)$/.test(tag) && attrName === 'href' ||
    tag === 'img' && /^(?:src|longdesc|usemap)$/.test(attrName) ||
    tag === 'object' && /^(?:classid|codebase|data|usemap)$/.test(attrName) ||
    tag === 'q' && attrName === 'cite' ||
    tag === 'blockquote' && attrName === 'cite' ||
    (tag === 'ins' || tag === 'del') && attrName === 'cite' ||
    tag === 'form' && attrName === 'action' ||
    tag === 'input' && (attrName === 'src' || attrName === 'usemap') ||
    tag === 'head' && attrName === 'profile' ||
    tag === 'script' && (attrName === 'src' || attrName === 'for')
  );
}

function isNumberTypeAttribute(attrName, tag) {
  return (
    /^(?:a|area|object|button)$/.test(tag) && attrName === 'tabindex' ||
    tag === 'input' && (attrName === 'maxlength' || attrName === 'tabindex') ||
    tag === 'select' && (attrName === 'size' || attrName === 'tabindex') ||
    tag === 'textarea' && /^(?:rows|cols|tabindex)$/.test(attrName) ||
    tag === 'colgroup' && attrName === 'span' ||
    tag === 'col' && attrName === 'span' ||
    (tag === 'th' || tag === 'td') && (attrName === 'rowspan' || attrName === 'colspan')
  );
}

function isLinkType(tag, attrs, value) {
  if (tag !== 'link') {
    return false;
  }
  for (var i = 0, len = attrs.length; i < len; i++) {
    if (attrs[i].name === 'rel' && attrs[i].value === value) {
      return true;
    }
  }
}

function isMediaQuery(tag, attrs, attrName) {
  return attrName === 'media' && (isLinkType(tag, attrs, 'stylesheet') || isStyleSheet(tag, attrs));
}

var srcsetTags = createMapFromString('img,source');

function isSrcset(attrName, tag) {
  return attrName === 'srcset' && srcsetTags(tag);
}

// The candidates of a `srcset` value, split at each comma with whitespace before or after it,
// which goes with it (as `value.split(/\s+,\s*|\s*,\s+/)`, which would try every position of a
// whitespace run that no comma follows)
function splitSrcset(value) {
  var candidates = [];
  var start = 0;
  for (var comma = value.indexOf(','); comma !== -1; comma = value.indexOf(',', comma + 1)) {
    var before = comma;
    while (before > start && isSpace(value.charCodeAt(before - 1))) {
      before--;
    }
    var after = comma + 1;
    while (after < value.length && isSpace(value.charCodeAt(after))) {
      after++;
    }
    if (before < comma || after > comma + 1) {
      candidates.push(value.slice(start, before));
      start = after;
      comma = after - 1;
    }
  }
  candidates.push(value.slice(start));
  return candidates;
}

// The descriptor at the end of a `srcset` candidate, after the whitespace before it, as
// `candidate.match(/\s+([1-9][0-9]*w|[0-9]+(?:\.[0-9]+)?x)$/)` (which would try every position
// of a whitespace run that no descriptor follows)
function matchSrcsetDescriptor(candidate) {
  var descriptorStart = candidate.length;
  while (descriptorStart > 0 && !isSpace(candidate.charCodeAt(descriptorStart - 1))) {
    descriptorStart--;
  }
  var descriptor = candidate.slice(descriptorStart);
  if (!descriptorStart || !/^(?:[1-9][0-9]*w|[0-9]+(?:\.[0-9]+)?x)$/.test(descriptor)) {
    return null;
  }
  return [candidate.slice(trailingRunStart(candidate.slice(0, descriptorStart), isSpace)), descriptor];
}

// Named character references that HTML resolves without a semicolon
var LEGACY_REFERENCE_NAMES = 'Iacute|aacute|uacute|plusmn|Otilde|otilde|agrave|Agrave|Yacute|yacute|Oslash|oslash|atilde|Atilde|brvbar|ccedil|Ccedil|Ograve|curren|divide|eacute|Eacute|ograve|Oacute|egrave|Egrave|Ugrave|frac12|frac14|frac34|ugrave|oacute|iacute|Ntilde|ntilde|Uacute|middot|igrave|Igrave|iquest|Aacute|cedil|laquo|micro|iexcl|Icirc|icirc|acirc|Ucirc|Ecirc|ocirc|Ocirc|ecirc|ucirc|Aring|aring|AElig|aelig|acute|pound|raquo|Acirc|times|THORN|szlig|thorn|COPY|auml|ordf|ordm|Uuml|macr|uuml|Auml|ouml|Ouml|para|nbsp|euml|quot|QUOT|Euml|yuml|cent|sect|copy|sup1|sup2|sup3|iuml|Iuml|ETH|shy|reg|not|yen|amp|AMP|REG|uml|eth|deg|gt|GT|LT|lt';
// Ampersands text would read as starting a character reference, for `&amp` to precede
var RE_LEGACY_ENTITIES = new RegExp('&((?:' + LEGACY_REFERENCE_NAMES + ')(?!;)|[0-9a-zA-Z]+;|#[0-9]|#[xX][0-9a-fA-F])', 'g');
// Ampersands an attribute value would read as starting a character reference (which a legacy name
// followed by `=` or an alphanumeric does not)
var RE_AMP_REFERENCE_ATTR = new RegExp('&(?=(?:' + LEGACY_REFERENCE_NAMES + ')(?![=0-9a-zA-Z])|[0-9a-zA-Z]+;|#[0-9]|#[xX][0-9a-fA-F])', 'g');

// Escape the ampersands that browsers would read as starting a character reference
function escapeReferences(value) {
  return value && value.indexOf('&') !== -1 ? value.replace(RE_AMP_REFERENCE_ATTR, '&amp;') : value;
}

var RE_REFERENCE = /&#?[0-9a-z]+;?/gi;
var RE_DELIMITER_CHARS = /[#$%@[\]{}]/g;

// Escape the characters template delimiters consist of (e.g. `{{`) that a value refers to,
// as decoded they could be template code
function escapeDelimiters(value, source) {
  var referenced = (source.match(RE_REFERENCE) || []).map(function(reference) {
    return decode(reference, { isAttributeValue: true });
  }).join('');
  return value.replace(RE_DELIMITER_CHARS, function(char) {
    return referenced.indexOf(char) === -1 ? char : '&#' + char.charCodeAt(0) + ';';
  });
}

// Whether an escaped ampersand runs into a placeholder, for which a template may render the
// rest of a character reference (e.g. `&amp;<?= $a ?>`), so that it has to stay escaped
function holdsOpenReference(value, markers, toSource) {
  if (value.indexOf('&') === -1) {
    return false;
  }
  return markers.some(function(marker) {
    if (value.indexOf(marker) === -1) {
      return false;
    }
    var pattern = new RegExp('&(?:amp|#0*38|#x0*26);?#?[0-9a-z]*((?:\\t|<!--)' + marker + '[0-9]+(?:' + marker + '|-->))', 'gi');
    for (var match = pattern.exec(value); match; match = pattern.exec(value)) {
      // Placeholders include the whitespace around what they stand for
      if (!/^\s/.test(toSource(match[1]))) {
        return true;
      }
    }
    return false;
  });
}

// The special URL schemes (in whose URLs backslashes are slashes), with their default ports
var SPECIAL_URL_SCHEME_PORTS = {
  ftp: '21',
  file: '',
  http: '80',
  https: '443',
  ws: '80',
  wss: '443'
};

var RE_URL_SCHEME = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;

function isSpecialURLScheme(scheme) {
  return Object.prototype.hasOwnProperty.call(SPECIAL_URL_SCHEME_PORTS, scheme);
}

function isURLSlash(char, special) {
  return char === '/' || special && char === '\\';
}

function isC0ControlOrSpace(code) {
  return code <= 32;
}

// The host of the authority at the start of `rest`, in a URL with `scheme`, as browsers read it
// (with its port, unless that's the default one)
function readURLHost(rest, scheme) {
  var special = isSpecialURLScheme(scheme);
  var host = rest.match(special ? /^[^/\\?#]*/ : /^[^/?#]*/)[0];
  if (scheme === 'file') {
    host = host.toLowerCase();
    return host === 'localhost' ? '' : host;
  }
  host = host.slice(host.lastIndexOf('@') + 1);
  var port = '';
  var colon = host.lastIndexOf(':');
  if (colon > host.lastIndexOf(']')) {
    port = host.slice(colon + 1);
    host = host.slice(0, colon);
    if (!/^[0-9]*$/.test(port)) {
      throw new Error('Invalid URL port: ' + port);
    }
    port = port && String(+port);
    if (special && port === SPECIAL_URL_SCHEME_PORTS[scheme]) {
      port = '';
    }
  }
  if (special) {
    if (!host) {
      throw new Error('Invalid URL host: ' + rest);
    }
    host = host.toLowerCase();
  }
  return port ? host + ':' + port : host;
}

// The scheme and host of `url` as browsers resolve it (as `new URL(url, base)` would) against
// `base` (as this returns it for an absolute URL), throwing where it doesn't resolve
function parseURLOrigin(url, base) {
  // Browsers drop the C0 controls and spaces around a URL, and the tabs and newlines in it
  url = url.replace(/[\t\n\r]/g, '');
  var start = 0;
  while (start < url.length && isC0ControlOrSpace(url.charCodeAt(start))) {
    start++;
  }
  url = url.slice(start, trailingRunStart(url, isC0ControlOrSpace));
  var match = RE_URL_SCHEME.exec(url);
  // Nothing resolves against a base with an opaque path (e.g. `javascript:...`), but a fragment
  if (!match && (!base || base.opaque && url.charAt(0) !== '#')) {
    throw new Error('Invalid URL: ' + url);
  }
  var scheme = match ? match[1].toLowerCase() : base.scheme;
  var rest = match ? url.slice(match[0].length) : url;
  var special = isSpecialURLScheme(scheme);
  var slashes = 0;
  while (slashes < rest.length && isURLSlash(rest.charAt(slashes), special)) {
    slashes++;
  }
  var host;
  if (scheme === 'file') {
    if (slashes > 1) {
      host = readURLHost(rest.slice(2), scheme);
    }
    else {
      host = base && base.scheme === 'file' ? base.host : '';
    }
  }
  else if (special && match && (!base || base.scheme !== scheme)) {
    // A special scheme other than that of the base is followed by the host, after any slashes
    host = readURLHost(rest.slice(slashes), scheme);
  }
  else if (slashes > 1) {
    host = readURLHost(rest.slice(special ? slashes : 2), scheme);
  }
  else {
    host = match && !special ? '' : base.host;
  }
  return {
    scheme: scheme,
    host: host,
    opaque: !special && rest.charAt(0) !== '/'
  };
}

// The scheme and host a browser ends up with for a URL in the markup
function resolveOrigin(url, site, ignoreWww) {
  var origin = parseURLOrigin(decode(url, { isAttributeValue: true }), site ? parseURLOrigin(String(site)) : null);
  return origin.scheme + '://' + (ignoreWww ? origin.host.replace(/^www\./, '') : origin.host);
}

function cleanAttributeValue(tag, attrName, attrValue, options, attrs, markers) {
  if (isEventAttribute(attrName, options)) {
    attrValue = trimWhitespace(attrValue).replace(/^javascript:\s*/i, '');
    if (options.minifyJS === identity) {
      return attrValue;
    }
    // Browsers decode attribute values before running event-handler JS,
    // so decode first for the minifier to get valid JavaScript
    var code = !options.decodeEntities && attrValue.indexOf('&') !== -1 ? decode(attrValue, { isAttributeValue: true }) : attrValue;
    var result = options.minifyJS(code, true);
    // With `decodeEntities`, `normalizeAttr` escapes the value
    return options.decodeEntities ? result : escapeReferences(result);
  }
  else if (attrName === 'class') {
    attrValue = trimWhitespace(attrValue);
    if (options.sortClassName) {
      attrValue = options.sortClassName(attrValue);
    }
    else {
      attrValue = collapseWhitespaceAll(attrValue);
    }
    return attrValue;
  }
  else if (isUriTypeAttribute(attrName, tag)) {
    attrValue = trimWhitespace(attrValue);
    return isLinkType(tag, attrs, 'canonical') ? attrValue : options.minifyURLs(attrValue);
  }
  else if (isNumberTypeAttribute(attrName, tag)) {
    return trimWhitespace(attrValue);
  }
  else if (attrName === 'style') {
    attrValue = trimWhitespace(attrValue);
    if (attrValue) {
      if (/;$/.test(attrValue) && !/&#?[0-9a-zA-Z]+;$/.test(attrValue)) {
        attrValue = trimSpaceEnd(attrValue.slice(0, -1)) + ';';
      }
      if (options.minifyCSS === identity) {
        return attrValue;
      }
      // As with event handlers, minify what browsers read
      var css = !options.decodeEntities && attrValue.indexOf('&') !== -1 ? decode(attrValue, { isAttributeValue: true }) : attrValue;
      var minified = options.minifyCSS(css, 'inline');
      // Left alone (e.g. on a minification error), the value stays as written
      if (minified === css) {
        return attrValue;
      }
      // With `decodeEntities`, `normalizeAttr` escapes the value
      if (options.decodeEntities) {
        return minified;
      }
      // Decoded template delimiters would be template code (unlike placeholders)
      minified = escapeReferences(minified).replace(/<(?=[?%!])/g, function(char, offset, text) {
        return (markers || []).some(function(marker) {
          return text.slice(offset, offset + 4 + marker.length) === '<!--' + marker;
        }) ? char : '&lt;';
      });
      return escapeDelimiters(minified, attrValue);
    }
    return attrValue;
  }
  else if (isSrcset(attrName, tag)) {
    // https://html.spec.whatwg.org/multipage/embedded-content.html#attr-img-srcset
    attrValue = splitSrcset(trimWhitespace(attrValue)).map(function(candidate) {
      var url = candidate;
      var descriptor = '';
      var match = matchSrcsetDescriptor(candidate);
      if (match) {
        url = url.slice(0, -match[0].length);
        var num = +match[1].slice(0, -1);
        var suffix = match[1].slice(-1);
        if (num !== 1 || suffix !== 'x') {
          descriptor = ' ' + num + suffix;
        }
      }
      var minified = options.minifyURLs(url);
      // Browsers skip commas at the start of a candidate, so the rest would become the URL
      if (minified !== url && decode(String(minified), { isAttributeValue: true }).charAt(0) === ',') {
        minified = url;
      }
      return minified + descriptor;
    }).join(', ');
  }
  else if (isMetaViewport(tag, attrs) && attrName === 'content') {
    // Each run of digits is matched whole, with or without a fraction, as `[0-9]+\.[0-9]+`
    // tries every digit of a run that no fraction follows
    attrValue = attrValue.replace(/\s+/g, '').replace(/[0-9]+(?:\.[0-9]+)?/g, function(numString) {
      // "0.90000" -> "0.9"
      // "1.0" -> "1"
      // "1.0001" -> "1.0001" (unchanged)
      // "10" -> "10" (unchanged)
      return numString.indexOf('.') === -1 ? numString : (+numString).toString();
    });
  }
  else if (isContentSecurityPolicy(tag, attrs) && attrName.toLowerCase() === 'content') {
    return collapseWhitespaceAll(attrValue);
  }
  else if (options.customAttrCollapse && options.customAttrCollapse.test(attrName)) {
    attrValue = attrValue.replace(/\n+|\r+|\s{2,}/g, '');
  }
  else if (tag === 'script' && attrName === 'type') {
    // Whitespace around each `;` goes (as with `/\s*;\s*/g`, which would try every position
    // of a whitespace run that no `;` follows)
    attrValue = trimWhitespace(attrValue.split(';').map(function(part, index, parts) {
      if (index > 0) {
        part = part.replace(/^\s+/, '');
      }
      return index < parts.length - 1 ? trimSpaceEnd(part) : part;
    }).join(';'));
  }
  else if (isMediaQuery(tag, attrs, attrName)) {
    attrValue = trimWhitespace(attrValue);
    return options.minifyCSS(attrValue, 'media');
  }
  return attrValue;
}

function isMetaViewport(tag, attrs) {
  if (tag !== 'meta') {
    return false;
  }
  for (var i = 0, len = attrs.length; i < len; i++) {
    if (attrs[i].name === 'name' && attrs[i].value === 'viewport') {
      return true;
    }
  }
}

function isContentSecurityPolicy(tag, attrs) {
  if (tag !== 'meta') {
    return false;
  }
  for (var i = 0, len = attrs.length; i < len; i++) {
    if (attrs[i].name.toLowerCase() === 'http-equiv' && attrs[i].value.toLowerCase() === 'content-security-policy') {
      return true;
    }
  }
}

function ignoreCSS(id) {
  return '/* clean-css ignore:start */' + id + '/* clean-css ignore:end */';
}

// Wrap CSS declarations for CleanCSS > 3.x
// See https://github.com/jakubpawlowicz/clean-css/issues/418
function wrapCSS(text, type) {
  switch (type) {
    case 'inline':
      return '*{' + text + '}';
    case 'media':
      return '@media ' + text + '{a{top:0}}';
    default:
      return text;
  }
}

function unwrapCSS(text, type) {
  var matches;
  switch (type) {
    case 'inline':
      matches = text.match(/^\*\{([\s\S]*)\}$/);
      break;
    case 'media':
      // The query ends at the first brace, without the whitespace before it (as with
      // `([\s\S]*?)\s*{`, which would try every position of a whitespace run in the query)
      matches = text.match(/^@media ([^{]*){[\s\S]*}$/);
      if (matches) {
        matches[1] = trimSpaceEnd(matches[1]);
      }
      break;
  }
  return matches ? matches[1] : text;
}

function cleanConditionalComment(comment, options) {
  return options.processConditionalComments ? comment.replace(/^(\[if\s[^\]]+]>)([\s\S]*?)(<!\[endif])$/, function(match, prefix, text, suffix) {
    return prefix + minify(text, options, true) + suffix;
  }) : comment;
}

// A tag name ends at whitespace, a slash, or the closing bracket, so `</scriptx>` names a
// different element and leaves the body running
var RE_SCRIPT_END = /<\/script(?=[\s/>])/i;
// The `<` of an end tag of `fallbackTags`, whose content is markup to the minifier but raw text to
// browsers (`noscript` where scripting is enabled), which end the element at that tag even within
// an attribute value
var RE_FALLBACK_END = /<(?=\/(?:noscript|noframes|noembed)[\s/>])/gi;
var fallbackTags = createMapFromString('noembed,noframes,noscript');
// The `<` of an end tag in CSS that ends the `style` element, or a fallback element around it,
// which only decoded escapes can have put there
var RE_STYLE_END = /<(?=\/(?:style|noscript|noframes|noembed)[\s/>])/i;

// Whether content would end the `script` or `style` element holding it (or, for `style`,
// a fallback element like `noscript` around it), or, by way of `<script` after an open
// `<!--`, keep a `script` element from ending at its end tag
// https://html.spec.whatwg.org/multipage/scripting.html#restrictions-for-contents-of-script-elements
function breaksRawText(content, tag) {
  if (tag !== 'script') {
    return content.search(RE_STYLE_END) !== -1;
  }
  if (content.search(RE_SCRIPT_END) !== -1) {
    return true;
  }
  var start = 0;
  while ((start = content.indexOf('<!--', start)) !== -1) {
    // The dashes of `<!--` may be those of `-->`, too (`<!-->`)
    var end = content.indexOf('-->', start + 2);
    if (/<script[\s/>]/i.test(end === -1 ? content.slice(start) : content.slice(start, end))) {
      return true;
    }
    if (end === -1) {
      return false;
    }
    start = end + 3;
  }
  return false;
}

// `insideFallback` says whether an element around it, like `noscript`, ends at its end tag here, too;
// `toSource` puts back what placeholders stand for
function processScript(text, options, tag, currentAttrs, insideFallback, toSource) {
  for (var i = 0, len = currentAttrs.length; i < len; i++) {
    if (currentAttrs[i].name.toLowerCase() === 'type' &&
        options.processScripts.indexOf(currentAttrs[i].value) > -1) {
      // Minifying may decode what the template escapes for the element around it; placeholders
      // are put back, as what the markup holds is read with its own (with options of its own,
      // as minifying template code wraps the minifiers)
      var minified = minify(toSource ? toSource(text) : text, Object.create(options));
      return breaksRawText(minified, tag) || insideFallback && minified.search(RE_FALLBACK_END) !== -1 ? text : minified;
    }
  }
  return text;
}

// Tag omission rules from https://html.spec.whatwg.org/multipage/syntax.html#optional-tags
// with the following deviations:
// - retain <body> if followed by <noscript>
// - </rb>, </rt>, </rtc>, </rp> & </tfoot> follow https://www.w3.org/TR/html5/syntax.html#optional-tags
// - retain all tags which are adjacent to non-standard HTML tags
var optionalStartTags = createMapFromString('html,head,body,colgroup,tbody');
var optionalEndTags = createMapFromString('html,head,body,li,dt,dd,p,rb,rt,rtc,rp,optgroup,option,colgroup,caption,thead,tbody,tfoot,tr,td,th');
var headerTags = createMapFromString('meta,link,script,style,template,noscript');
var descriptionTags = createMapFromString('dt,dd');
var pBlockTags = createMapFromString('address,article,aside,blockquote,details,div,dl,fieldset,figcaption,figure,footer,form,h1,h2,h3,h4,h5,h6,header,hgroup,hr,main,menu,nav,ol,p,pre,section,table,ul');
var pInlineTags = createMapFromString('a,audio,del,ins,map,noscript,video');
var rubyTags = createMapFromString('rb,rt,rtc,rp');
var rtcTag = createMapFromString('rb,rtc,rp');
var optionTag = createMapFromString('option,optgroup');
var tableContentTags = createMapFromString('tbody,tfoot');
var tableSectionTags = createMapFromString('thead,tbody,tfoot');
var cellTags = createMapFromString('td,th');
var topLevelTags = createMapFromString('html,head,body');
var compactTags = createMapFromString('html,body');
var looseTags = createMapFromString('head,colgroup,caption');
var trailingTags = createMapFromString('dt,thead');
var htmlTags = createMapFromString('a,abbr,acronym,address,applet,area,article,aside,audio,b,base,basefont,bdi,bdo,bgsound,big,blink,blockquote,body,br,button,canvas,caption,center,cite,code,col,colgroup,command,content,data,datalist,dd,del,details,dfn,dialog,dir,div,dl,dt,element,em,embed,fieldset,figcaption,figure,font,footer,form,frame,frameset,h1,h2,h3,h4,h5,h6,head,header,hgroup,hr,html,i,iframe,image,img,input,ins,isindex,kbd,keygen,label,legend,li,link,listing,main,map,mark,marquee,menu,menuitem,meta,meter,multicol,nav,nobr,noembed,noframes,noscript,object,ol,optgroup,option,output,p,param,picture,plaintext,pre,progress,q,rb,rp,rt,rtc,ruby,s,samp,script,section,select,shadow,small,source,spacer,span,strike,strong,style,sub,summary,sup,table,tbody,td,template,textarea,tfoot,th,thead,time,title,tr,track,tt,u,ul,var,video,wbr,xmp');

function canRemoveParentTag(optionalStartTag, tag) {
  switch (optionalStartTag) {
    case 'html':
    case 'head':
      return true;
    case 'body':
      return !headerTags(tag);
    case 'colgroup':
      return tag === 'col';
    case 'tbody':
      return tag === 'tr';
  }
  return false;
}

function isStartTagMandatory(optionalEndTag, tag) {
  switch (tag) {
    case 'colgroup':
      return optionalEndTag === 'colgroup';
    case 'tbody':
      return tableSectionTags(optionalEndTag);
  }
  return false;
}

function canRemovePrecedingTag(optionalEndTag, tag) {
  switch (optionalEndTag) {
    case 'html':
    case 'head':
    case 'body':
    case 'colgroup':
    case 'caption':
      return true;
    case 'li':
    case 'optgroup':
    case 'tr':
      return tag === optionalEndTag;
    case 'dt':
    case 'dd':
      return descriptionTags(tag);
    case 'p':
      return pBlockTags(tag);
    case 'rb':
    case 'rt':
    case 'rp':
      return rubyTags(tag);
    case 'rtc':
      return rtcTag(tag);
    case 'option':
      return optionTag(tag);
    case 'thead':
    case 'tbody':
      return tableContentTags(tag);
    case 'tfoot':
      return tag === 'tbody';
    case 'td':
    case 'th':
      return cellTags(tag);
  }
  return false;
}

var reEmptyAttribute = new RegExp(
  '^(?:class|id|style|title|lang|dir|on(?:focus|blur|change|click|dblclick|mouse(' +
    '?:down|up|over|move|out)|key(?:press|down|up)))$');

function canDeleteEmptyAttribute(tag, attrName, attrValue, options) {
  var isValueEmpty = !attrValue || /^\s*$/.test(attrValue);
  if (!isValueEmpty) {
    return false;
  }
  if (typeof options.removeEmptyAttributes === 'function') {
    return options.removeEmptyAttributes(attrName, tag);
  }
  return tag === 'input' && attrName === 'value' || reEmptyAttribute.test(attrName);
}

function hasAttrName(name, attrs) {
  for (var i = attrs.length - 1; i >= 0; i--) {
    if (attrs[i].name === name) {
      return true;
    }
  }
  return false;
}

function canRemoveElement(tag, attrs) {
  switch (tag) {
    case 'textarea':
      return false;
    case 'audio':
    case 'script':
    case 'video':
      if (hasAttrName('src', attrs)) {
        return false;
      }
      break;
    case 'iframe':
      if (hasAttrName('src', attrs) || hasAttrName('srcdoc', attrs)) {
        return false;
      }
      break;
    case 'object':
      if (hasAttrName('data', attrs)) {
        return false;
      }
      break;
    case 'applet':
      if (hasAttrName('code', attrs)) {
        return false;
      }
      break;
  }
  return true;
}

function canCollapseWhitespace(tag) {
  return !/^(?:script|style|pre|textarea)$/.test(tag);
}

function canTrimWhitespace(tag) {
  return !/^(?:pre|textarea)$/.test(tag);
}

// Decoding references or CSS and JavaScript escapes may have written the end tag of a `noscript`
// element around this one. One in the source is escaped, too, as what is decoded after it, here or
// in later attributes, would be markup.
function escapeFallbackEnd(value) {
  return typeof value === 'string' && value.indexOf('</') !== -1 ? value.replace(RE_FALLBACK_END, '&lt;') : value;
}

function normalizeAttr(attr, attrs, tag, options, markers, toSource) {
  var attrName = options.name(attr.name),
      attrValue = attr.value;

  // What a template may complete into a character reference stays escaped
  if (attrValue && markers && markers.length) {
    var minifiesDecoded = isEventAttribute(attrName, options) ?
      options.minifyJS !== identity :
      attrName === 'style' && options.minifyCSS !== identity;
    if ((minifiesDecoded || options.decodeEntities) && holdsOpenReference(attrValue, markers, toSource)) {
      if (minifiesDecoded) {
        return {
          attr: attr,
          name: attrName,
          value: escapeFallbackEnd(attrValue)
        };
      }
      options = Object.create(options);
      options.decodeEntities = false;
    }
  }

  if (options.decodeEntities && attrValue) {
    attrValue = decode(attrValue, { isAttributeValue: true });
  }

  if (options.removeRedundantAttributes &&
    isAttributeRedundant(tag, attrName, attrValue, attrs) ||
    options.removeScriptTypeAttributes && tag === 'script' &&
    attrName === 'type' && isScriptTypeAttribute(attrValue) && !keepScriptTypeAttribute(attrValue) ||
    options.removeStyleLinkTypeAttributes && (tag === 'style' || tag === 'link') &&
    attrName === 'type' && isStyleLinkTypeAttribute(attrValue)) {
    return;
  }

  if (attrValue) {
    attrValue = cleanAttributeValue(tag, attrName, attrValue, options, attrs, markers);
  }

  if (options.removeEmptyAttributes &&
      canDeleteEmptyAttribute(tag, attrName, attrValue, options)) {
    return;
  }

  if (options.decodeEntities && attrValue) {
    attrValue = escapeReferences(attrValue);
  }

  attrValue = escapeFallbackEnd(attrValue);

  return {
    attr: attr,
    name: attrName,
    value: attrValue
  };
}

// `toSource` puts back what placeholders stand for
function buildAttr(normalized, hasUnarySlash, options, isLast, uidAttr, toSource) {
  var attrName = normalized.name,
      attrValue = normalized.value,
      attr = normalized.attr,
      attrQuote = attr.quote,
      attrFragment,
      emittedAttrValue;

  if (typeof attrValue !== 'undefined' && (!options.removeAttributeQuotes ||
      ~attrValue.indexOf(uidAttr) || !canRemoveAttributeQuotes(attrValue))) {
    if (!options.preventAttributesEscaping) {
      if (typeof options.quoteCharacter === 'undefined') {
        var apos = (attrValue.match(/'/g) || []).length;
        var quot = (attrValue.match(/"/g) || []).length;
        attrQuote = apos < quot ? '\'' : '"';
      }
      else {
        attrQuote = options.quoteCharacter === '\'' ? '\'' : '"';
      }
      // What a placeholder stands for isn't escaped, so it can't move into quotes it holds
      if (attr.quote && attrQuote !== attr.quote && toSource) {
        var source = toSource(attrValue);
        if (source !== attrValue && source.indexOf(attrQuote) !== -1) {
          attrQuote = attr.quote;
        }
      }
      if (attrQuote === '"') {
        attrValue = attrValue.replace(/"/g, '&#34;');
      }
      else {
        attrValue = attrValue.replace(/'/g, '&#39;');
      }
    }
    emittedAttrValue = attrQuote + attrValue + attrQuote;
    if (!isLast && !options.removeTagWhitespace) {
      emittedAttrValue += ' ';
    }
  }
  // make sure trailing slash is not interpreted as HTML self-closing tag
  else if (isLast && !hasUnarySlash && !/\/$/.test(attrValue)) {
    emittedAttrValue = attrValue;
  }
  else {
    emittedAttrValue = attrValue + ' ';
  }

  if (typeof attrValue === 'undefined' || options.collapseBooleanAttributes &&
      isBooleanAttribute(attrName.toLowerCase(), attrValue.toLowerCase())) {
    attrFragment = attrName;
    if (!isLast) {
      attrFragment += ' ';
    }
  }
  else {
    attrFragment = attrName + attr.customAssign + emittedAttrValue;
  }

  return attr.customOpen + attrFragment + attr.customClose;
}

function identity(value) {
  return value;
}

// Removes the `-->` on a last line of its own that hid a script from old browsers (as
// `code.replace(/\n\s*-->\s*$/, '')` does, which would try every line break of a run that no
// `-->` follows)
function removeCommentEnd(code) {
  var trimmed = trimSpaceEnd(code);
  if (trimmed.slice(-3) !== '-->') {
    return code;
  }
  var rest = trimmed.slice(0, -3);
  var body = trimSpaceEnd(rest);
  return rest.indexOf('\n', body.length) === -1 ? code : body;
}

function processOptions(values) {
  var options = {
    name: function(name) {
      return name.toLowerCase();
    },
    canCollapseWhitespace: canCollapseWhitespace,
    canTrimWhitespace: canTrimWhitespace,
    html5: true,
    ignoreCustomComments: [
      /^!/,
      /^\s*#/
    ],
    ignoreCustomFragments: [
      /<%[\s\S]*?%>/,
      /<\?[\s\S]*?\?>/
    ],
    includeAutoGeneratedTags: true,
    log: identity,
    minifyCSS: identity,
    minifyJS: identity,
    minifyURLs: identity
  };
  // Whether URLs are minified by RelateUrl, which doesn't read CSS escapes
  var relatesURLs = false;
  Object.keys(values).forEach(function(key) {
    var value = values[key];
    if (key === 'caseSensitive') {
      if (value) {
        options.name = identity;
      }
    }
    else if (key === 'log') {
      if (typeof value === 'function') {
        options.log = value;
      }
    }
    else if (key === 'minifyCSS' && typeof value !== 'function') {
      if (!value) {
        return;
      }
      if (typeof value !== 'object') {
        value = {};
      }
      options.minifyCSS = function(text, type) {
        // A URL ends at its closing quote, or unquoted, at a space or a parenthesis that isn't escaped
        text = text.replace(/(url\s*\(\s*)(?:"([^"]*)"|'([^']*)'|((?:[^\s()\\]|\\\S)+))(\s*\))/ig, function(match, prefix, doubleQuoted, singleQuoted, unquoted, suffix) {
          var quote = typeof doubleQuoted === 'string' ? '"' : typeof singleQuoted === 'string' ? '\'' : '';
          var url = quote === '"' ? doubleQuoted : quote ? singleQuoted : unquoted;
          if (relatesURLs && url.indexOf('\\') !== -1) {
            return match;
          }
          return prefix + quote + options.minifyURLs(url) + quote + suffix;
        });
        var cleanCssOutput = new CleanCSS(value).minify(wrapCSS(text, type));
        if (cleanCssOutput.errors.length > 0) {
          cleanCssOutput.errors.forEach(options.log);
          return text;
        }
        return unwrapCSS(cleanCssOutput.styles, type);
      };
    }
    else if (key === 'minifyJS' && typeof value !== 'function') {
      if (!value) {
        return;
      }
      if (typeof value !== 'object') {
        value = {};
      }
      (value.parse || (value.parse = {})).bare_returns = false;
      options.minifyJS = function(text, inline) {
        var start = text.match(/^\s*<!--.*/);
        var code = start ? removeCommentEnd(text.slice(start[0].length)) : text;
        value.parse.bare_returns = inline;
        var result = Terser.minify(code, value);
        if (result.error) {
          options.log(result.error);
          return text;
        }
        return result.code.replace(/;$/, '');
      };
    }
    else if (key === 'minifyURLs' && typeof value !== 'function') {
      if (!value) {
        return;
      }
      if (typeof value === 'string') {
        value = { site: value };
      }
      else if (typeof value !== 'object') {
        value = {};
      }
      relatesURLs = true;
      options.minifyURLs = function(text) {
        try {
          var url = RelateUrl.relate(text, value);
          // A shortened URL can mean something else on its own, such as `javascript:...` or `//host`
          var isSafe = resolveOrigin(url, value.site, value.ignore_www) === resolveOrigin(text, value.site, value.ignore_www);
          return isSafe ? url : text;
        }
        catch (err) {
          options.log(err);
          return text;
        }
      };
    }
    else {
      options[key] = value;
    }
  });
  return options;
}

// Replaces what the global `pattern` matches in `str`, with the whitespace before it, as a
// leading `(\s*)` on `pattern` would (`replacer` gets that whitespace after the match, then the
// groups); walking back from a match finds it, where such a `(\s*)` would try every position of
// a whitespace run that no match follows
function replaceWithSpaceBefore(str, pattern, replacer) {
  var result = '';
  var last = 0;
  pattern.lastIndex = 0;
  for (var match = pattern.exec(str); match; match = pattern.exec(str)) {
    var start = match.index;
    while (start > last && RE_SPACE_CHAR.test(str.charAt(start - 1))) {
      start--;
    }
    var prefix = str.slice(start, match.index);
    result += str.slice(last, start) + replacer.apply(null, [prefix + match[0], prefix].concat(match.slice(1)));
    last = pattern.lastIndex;
    if (!match[0]) {
      pattern.lastIndex++;
    }
  }
  return result + str.slice(last);
}

// Whether the markup before `index` ends in a tag that is not closed, so that what is put there
// would join that tag
function splitsTag(str, index) {
  var start = index;
  while (start > 0 && !/[\s>]/.test(str.charAt(start - 1))) {
    start--;
  }
  return /<(?:[a-z/!?]|$)/i.test(str.slice(start, index));
}

// Markup that ends within a tag
var RE_TAG_OPEN = /^(?:[^<]|<(?![a-z!/?]))*<(?=[a-z!/?])(?!!--)(?:[^=]|=\s*(?:"[^"]*"|'[^']*')|=(?!\s*["']))*$/i;
var RE_TAG_START_CHAR = /^[a-z!/?]/i;

function uniqueId(value) {
  var id;
  do {
    id = Math.random().toString(36).replace(/^0\.[0-9]*/, '');
  } while (~value.indexOf(id));
  return id;
}

// What each custom fragment placeholder (as the global `placeholder` matches them) in JavaScript
// reads as, in order: text of a string (by its quote), of a template literal or of a regular
// expression, or code; `null` where the code can't be tokenized
function readPlacements(code, placeholder) {
  var spans = [];
  try {
    var nextToken = Terser._tokenizer(code, '', true, true);
    for (var token = nextToken(); token.type !== 'eof'; token = nextToken()) {
      var context = token.type === 'string' ? token.quote : token.type === 'regexp' ? '/' : /^template/.test(token.type) ? '`' : '';
      if (context) {
        spans.push({ start: token.pos, end: token.endpos, context: context });
      }
    }
  }
  catch (err) {
    return null;
  }
  var placements = [];
  var index = 0;
  placeholder.lastIndex = 0;
  for (var match = placeholder.exec(code); match; match = placeholder.exec(code)) {
    while (index < spans.length && spans[index].end <= match.index) {
      index++;
    }
    var span = spans[index];
    placements.push({ text: match[0], index: match.index, context: span && span.start <= match.index ? span.context : 'code' });
  }
  return placements;
}

// Whether every placeholder minified JavaScript holds reads as it did in the source, in its
// order, and only once: Template code written for one kind of string, or for code, may break out
// of another (as a value escaped for single quotes, now in double quotes), and code written
// twice runs twice
function keepsPlacements(source, output, placeholder) {
  var before = readPlacements(source, placeholder);
  var after = before && readPlacements(output, placeholder);
  if (!after) {
    return false;
  }
  var placements = Object.create(null);
  before.forEach(function(placement) {
    placements[placement.text] = placement;
  });
  var last = -1;
  return after.every(function(placement) {
    var original = placements[placement.text];
    if (!original || original.index < last || original.context !== placement.context) {
      return false;
    }
    last = original.index;
    delete placements[placement.text];
    return true;
  });
}

var specialContentTags = createMapFromString('script,style');

function createSortFns(value, options, uidIgnore, uidAttr) {
  var attrChains = options.sortAttributes && Object.create(null);
  var classChain = options.sortClassName && new TokenChain();

  function attrNames(attrs) {
    return attrs.map(function(attr) {
      return options.name(attr.name);
    });
  }

  function shouldSkipUID(token, uid) {
    return !uid || token.indexOf(uid) === -1;
  }

  function shouldSkipUIDs(token) {
    return shouldSkipUID(token, uidIgnore) && shouldSkipUID(token, uidAttr);
  }

  function scan(input) {
    var currentTag, currentType;
    new HTMLParser(input, {
      // What is kept as written may be template code that doesn't parse
      continueOnParseError: true,
      start: function(tag, attrs) {
        if (attrChains) {
          if (!attrChains[tag]) {
            attrChains[tag] = new TokenChain();
          }
          attrChains[tag].add(attrNames(attrs).filter(shouldSkipUIDs));
        }
        for (var i = 0, len = attrs.length; i < len; i++) {
          var attr = attrs[i];
          if (classChain && attr.value && options.name(attr.name) === 'class') {
            classChain.add(trimWhitespace(attr.value).split(/[ \t\n\f\r]+/).filter(shouldSkipUIDs));
          }
          else if (options.processScripts && attr.name.toLowerCase() === 'type') {
            currentTag = tag;
            currentType = attr.value;
          }
        }
      },
      end: function() {
        currentTag = '';
      },
      chars: function(text) {
        if (options.processScripts && specialContentTags(currentTag) &&
            options.processScripts.indexOf(currentType) > -1) {
          scan(text);
        }
      }
    });
  }

  var log = options.log;
  var continueOnParseError = options.continueOnParseError;
  options.log = identity;
  options.sortAttributes = false;
  options.sortClassName = false;
  // Placeholders hide what template code holds, which the main pass reads where markup it spans
  // doesn't parse, so that only it can tell whether the input does
  options.continueOnParseError = true;
  scan(minify(value, options));
  options.continueOnParseError = continueOnParseError;
  options.log = log;
  if (attrChains) {
    var attrSorters = Object.create(null);
    for (var tag in attrChains) {
      attrSorters[tag] = attrChains[tag].createSorter();
    }
    options.sortAttributes = function(tag, attrs) {
      var sorter = attrSorters[tag];
      if (sorter) {
        var attrMap = Object.create(null);
        var names = attrNames(attrs);
        names.forEach(function(name, index) {
          (attrMap[name] || (attrMap[name] = [])).push(attrs[index]);
        });
        sorter.sort(names).forEach(function(name, index) {
          attrs[index] = attrMap[name].shift();
        });
      }
    };
  }
  if (classChain) {
    var sorter = classChain.createSorter();
    options.sortClassName = function(value) {
      return sorter.sort(value.split(/[ \n\f\r]+/)).join(' ');
    };
  }
}

function minify(value, options, partialMarkup) {
  // Whitespace at the end of the input, which stays where the end is kept as written
  var inputEnd = trailingWhitespace(value);
  if (options.collapseWhitespace) {
    value = collapseWhitespace(value, options, true, true);
  }

  var buffer = [],
      charsPrevTag,
      currentChars = '',
      hasChars,
      currentTag = '',
      currentAttrs = [],
      stackNoTrimWhitespace = [],
      stackNoCollapseWhitespace = [],
      optionalStartTag = '',
      optionalEndTag = '',
      ignoredMarkupChunks = [],
      ignoredCustomMarkupChunks = [],
      uidIgnore,
      reIgnorePlaceholder,
      uidAttr,
      uidPattern;
  // How many elements are open whose end tag ends them wherever it stands (see `RE_FALLBACK_END`),
  // in all and by name
  var fallbackDepth = 0,
      fallbackCounts = {};
  // Whether the end of the input was kept as written, where whitespace may be content
  var restKept = false;
  // Where the last walk of `trimTrailingWhitespace` began and the entry it stopped at, with the
  // last end tag it passed: What lies between, end tags and emptied text, a later walk that
  // gets there passes over alike, until an entry up to there changes (each walk passing over
  // all end tags before it would take quadratic time on deeply nested markup)
  var trimFrom = -1,
      trimStop = -1,
      trimRunEndTag = null;
  // Whether a node was removed since the last entry was written, which may have stood between
  // a `<` kept as text and what comes next (see `escapeOpenLt`)
  var removed = false;

  // temporarily replace ignored chunks with comments,
  // so that we don't have to worry what's there.
  // for all we care there might be
  // completely-horribly-broken-alien-non-html-emoj-cthulhu-filled content
  value = value.replace(/<!-- htmlmin:ignore -->([\s\S]*?)<!-- htmlmin:ignore -->/g, function(match, group1, offset, string) {
    // Where the comments split a tag, or what they hold ends within one, browsers read it with
    // what is outside them: Keep it as written
    if (splitsTag(string, offset) || splitsTag(string, offset + 23 + group1.length) ||
        RE_TAG_OPEN.test(group1.slice(group1.lastIndexOf('>') + 1))) {
      return match;
    }
    if (!uidIgnore) {
      uidIgnore = uniqueId(value);
      var pattern = new RegExp('^' + uidIgnore + '([0-9]+)$');
      if (options.ignoreCustomComments) {
        options.ignoreCustomComments = options.ignoreCustomComments.slice();
      }
      else {
        options.ignoreCustomComments = [];
      }
      options.ignoreCustomComments.push(pattern);
      reIgnorePlaceholder = new RegExp('^<!--' + uidIgnore + '([0-9]+)-->$');
    }
    var token = '<!--' + uidIgnore + ignoredMarkupChunks.length + '-->';
    ignoredMarkupChunks.push(group1);
    return token;
  });

  var customFragments = options.ignoreCustomFragments.map(function(re) {
    return re.source;
  });
  if (customFragments.length) {
    // The whitespace before a fragment goes with it (see `replaceWithSpaceBefore`)
    var reCustomIgnore = new RegExp('(?:' + customFragments.join('|') + ')+\\s*', 'g');
    // temporarily replace custom ignored fragments with unique attributes
    value = replaceWithSpaceBefore(value, reCustomIgnore, function(match) {
      if (!uidAttr) {
        uidAttr = uniqueId(value);
        // Placeholders, with the whitespace after them (and before them, see `replaceWithSpaceBefore`)
        uidPattern = new RegExp(uidAttr + '([0-9]+)' + uidAttr + '(\\s*)', 'g');
        // Unless enabled, `minifyCSS` stays `identity` for `style` attributes to be left as written
        if (options.minifyCSS && options.minifyCSS !== identity) {
          options.minifyCSS = (function(fn) {
            return function(text, type) {
              text = replaceWithSpaceBefore(text, uidPattern, function(match, prefix, index) {
                var chunks = ignoredCustomMarkupChunks[+index];
                return chunks[1] + uidAttr + index + uidAttr + chunks[2];
              });
              var ids = [];
              new CleanCSS().minify(wrapCSS(text, type)).warnings.forEach(function(warning) {
                var match = uidPattern.exec(warning);
                if (match) {
                  var id = uidAttr + match[1] + uidAttr;
                  text = text.replace(id, ignoreCSS(id));
                  ids.push(id);
                }
              });
              text = fn(text, type);
              ids.forEach(function(id) {
                text = text.replace(ignoreCSS(id), id);
              });
              return text;
            };
          })(options.minifyCSS);
        }
        // Unless enabled, `minifyJS` stays `identity` for event handlers to be left as written
        if (options.minifyJS && options.minifyJS !== identity) {
          options.minifyJS = (function(fn) {
            var placeholder = new RegExp(uidAttr + '[0-9]+' + uidAttr, 'g');
            return function(text, type) {
              var source = replaceWithSpaceBefore(text, uidPattern, function(match, prefix, index) {
                var chunks = ignoredCustomMarkupChunks[+index];
                return chunks[1] + uidAttr + index + uidAttr + chunks[2];
              });
              var minified = fn(source, type);
              if (typeof minified === 'string' && minified !== source && source.indexOf(uidAttr) !== -1 &&
                  !keepsPlacements(source, minified, placeholder)) {
                options.log('Keeping JavaScript as written, as minifying could move a custom fragment into another context');
                return text;
              }
              return minified;
            };
          })(options.minifyJS);
        }
      }
      var token = uidAttr + ignoredCustomMarkupChunks.length + uidAttr;
      // The fragment, with the whitespace before and after it (as `/^(\s*)[\s\S]*?(\s*)$/`
      // matches it, which would try every position of whitespace runs within it)
      var leading = /^\s*/.exec(match)[0];
      var rest = match.slice(leading.length);
      ignoredCustomMarkupChunks.push([match, leading, rest.slice(trimSpaceEnd(rest).length)]);
      return '\t' + token + '\t';
    });
  }

  if (options.sortAttributes && typeof options.sortAttributes !== 'function' ||
      options.sortClassName && typeof options.sortClassName !== 'function') {
    createSortFns(value, options, uidIgnore, uidAttr);
  }

  function _canCollapseWhitespace(tag, attrs) {
    return options.canCollapseWhitespace(tag, attrs, canCollapseWhitespace);
  }

  function _canTrimWhitespace(tag, attrs) {
    return options.canTrimWhitespace(tag, attrs, canTrimWhitespace);
  }

  function truncateBuffer(length) {
    buffer.length = Math.max(0, length);
    bufferChanged(buffer.length);
    removed = true;
  }

  function removeStartTag() {
    var index = buffer.length - 1;
    while (index > 0 && !/^<[^/!]/.test(buffer[index])) {
      index--;
    }
    truncateBuffer(index);
  }

  function removeEndTag() {
    var index = buffer.length - 1;
    while (index > 0 && !/^<\//.test(buffer[index])) {
      index--;
    }
    truncateBuffer(index);
  }

  // what custom fragment and `htmlmin:ignore` placeholders hold
  var markers = [uidAttr, uidIgnore].filter(Boolean);

  // put back what placeholders stand for
  function toSource(str) {
    if (uidPattern) {
      str = replaceWithSpaceBefore(str, uidPattern, function(match, prefix, index) {
        return ignoredCustomMarkupChunks[+index][0];
      });
    }
    if (uidIgnore) {
      str = str.replace(new RegExp('<!--' + uidIgnore + '([0-9]+)-->', 'g'), function(match, index) {
        return ignoredMarkupChunks[+index];
      });
    }
    return str;
  }

  var reFragmentWritten = uidAttr && new RegExp('\\t?' + uidAttr + '([0-9]+)' + uidAttr + '\\t?', 'g');
  var reIgnoreWritten = uidIgnore && new RegExp('<!--' + uidIgnore + '([0-9]+)-->', 'g');

  // put back what placeholders stand for as written, `htmlmin:ignore` blocks with the comments
  // around them (which the output, like `toSource`, leaves out), for markup to be read as browsers
  // read it
  function toWritten(str) {
    if (reFragmentWritten && str.indexOf(uidAttr) !== -1) {
      str = str.replace(reFragmentWritten, function(match, index) {
        var chunks = ignoredCustomMarkupChunks[+index];
        return chunks ? chunks[0] : match;
      });
    }
    if (reIgnoreWritten && str.indexOf(uidIgnore) !== -1) {
      str = str.replace(reIgnoreWritten, function(match, index) {
        var chunk = ignoredMarkupChunks[+index];
        return typeof chunk === 'string' ? '<!-- htmlmin:ignore -->' + chunk + '<!-- htmlmin:ignore -->' : match;
      });
    }
    return str;
  }

  // An entry of `buffer` up to `index` changed, which a walk passed over (see `trimFrom`)
  function bufferChanged(index) {
    if (index <= trimFrom) {
      trimFrom = -1;
    }
  }

  // look for trailing whitespaces, bypass any inline tags
  function trimTrailingWhitespace(index, nextTag) {
    var from = index;
    var endTag = null;
    for (; index >= 0 && _canTrimWhitespace(endTag); index--) {
      if (index === trimFrom && trimStop < trimFrom) {
        // On to where the last walk stopped, past what it passed over
        index = trimStop;
        if (trimRunEndTag !== null) {
          endTag = trimRunEndTag;
        }
        if (index < 0 || !_canTrimWhitespace(endTag)) {
          break;
        }
      }
      var str = buffer[index];
      var match = str.match(/^<\/([\w:-]+)>$/);
      if (match) {
        endTag = match[1];
      }
      else if (/>$/.test(str) || (buffer[index] = collapseWhitespaceSmart(str, null, nextTag, options))) {
        break;
      }
    }
    trimFrom = from;
    trimStop = index;
    trimRunEndTag = endTag;
  }

  // A `<` kept as text with `continueOnParseError` comes to stand before what wasn't next to it,
  // where what was between them is removed: Escape it where browsers would read it with `next`
  // as the start of a tag, comment, or doctype (`<<!---->img>`)
  function escapeOpenLt(next) {
    // Placeholders are written as what they stand for
    if (!options.continueOnParseError || !next || !RE_TAG_START_CHAR.test(toSource(next))) {
      return;
    }
    // Text runs up to the next `<`, so only a `<` with nothing but removed nodes after it,
    // which leave empty entries, `htmlmin:ignore` blocks that hold nothing, or none, is left
    // at the end of an entry
    for (var index = buffer.length - 1; index >= 0; index--) {
      var str = buffer[index];
      var ignored = uidIgnore && str && reIgnorePlaceholder.exec(str);
      if (ignored ? ignoredMarkupChunks[+ignored[1]] : str) {
        if (str.charAt(str.length - 1) === '<') {
          buffer[index] = str.slice(0, -1) + '&lt;';
          bufferChanged(index);
        }
        return;
      }
    }
  }

  // Every entry that may come to stand right after a `<` kept as text is written here (`written`
  // is what an `htmlmin:ignore` placeholder stands for, which comes in its place)
  function bufferPush(entry, written) {
    if (typeof written !== 'string') {
      written = entry;
    }
    if (written) {
      if (removed) {
        escapeOpenLt(written);
      }
      removed = false;
    }
    else {
      // Nothing is written in its place
      removed = true;
    }
    buffer.push(entry);
  }

  // look for trailing whitespaces from previously processed text
  // which may not be trimmed due to a following comment or an empty
  // element which has now been removed
  function squashTrailingWhitespace(nextTag) {
    var charsIndex = buffer.length - 1;
    if (buffer.length > 1) {
      var item = buffer[buffer.length - 1];
      if (/^(?:<!|$)/.test(item) && item.indexOf(uidIgnore) === -1) {
        charsIndex--;
      }
    }
    trimTrailingWhitespace(charsIndex, nextTag);
  }

  new HTMLParser(value, {
    partialMarkup: partialMarkup,
    continueOnParseError: options.continueOnParseError,
    customAttrAssign: options.customAttrAssign,
    customAttrSurround: options.customAttrSurround,
    html5: options.html5,
    toSource: toWritten,

    // `written`: All between name and end of a tag to be kept as written, as browsers read it
    // otherwise (with its slash, if any)
    start: function(tag, attrs, unary, unarySlash, autoGenerated, written) {
      if (tag.toLowerCase() === 'svg') {
        options = Object.create(options);
        options.caseSensitive = true;
        options.keepClosingSlash = true;
        options.name = identity;
      }
      var keepsWritten = typeof written === 'string';
      if (keepsWritten) {
        // Without an assignment, as one attribute that stands for all of them
        attrs = [{ name: written, customAssign: '', customOpen: '', customClose: '', quote: '' }];
      }
      tag = options.name(tag);
      currentTag = tag;
      charsPrevTag = tag;
      if (!inlineTextTags(tag)) {
        currentChars = '';
      }
      hasChars = false;
      currentAttrs = attrs;

      var optional = options.removeOptionalTags;
      if (optional) {
        var htmlTag = htmlTags(tag);
        // <html> may be omitted if first thing inside is not comment
        // <head> may be omitted if first thing inside is an element
        // <body> may be omitted if first thing inside is not space, comment, <meta>, <link>, <script>, <style> or <template>
        // <colgroup> may be omitted if first thing inside is <col>
        // <tbody> may be omitted if first thing inside is <tr>
        if (htmlTag && canRemoveParentTag(optionalStartTag, tag)) {
          removeStartTag();
        }
        optionalStartTag = '';
        // end-tag-followed-by-start-tag omission rules
        if (htmlTag && canRemovePrecedingTag(optionalEndTag, tag)) {
          removeEndTag();
          // <colgroup> cannot be omitted if preceding </colgroup> is omitted
          // <tbody> cannot be omitted if preceding </tbody>, </thead> or </tfoot> is omitted
          optional = !isStartTagMandatory(optionalEndTag, tag);
        }
        optionalEndTag = '';
      }

      // set whitespace flags for nested tags (eg. <code> within a <pre>)
      if (options.collapseWhitespace) {
        if (!stackNoTrimWhitespace.length) {
          squashTrailingWhitespace(tag);
        }
        if (!unary) {
          if (!_canTrimWhitespace(tag, attrs) || stackNoTrimWhitespace.length) {
            stackNoTrimWhitespace.push(tag);
          }
          if (!_canCollapseWhitespace(tag, attrs) || stackNoCollapseWhitespace.length) {
            stackNoCollapseWhitespace.push(tag);
          }
        }
      }

      var lowerTag = tag.toLowerCase();
      if (!unary && fallbackTags(lowerTag)) {
        fallbackDepth++;
        fallbackCounts[lowerTag] = (fallbackCounts[lowerTag] || 0) + 1;
      }

      var openTag = '<' + tag;
      // What is written includes the slash
      var hasUnarySlash = !keepsWritten && unarySlash && options.keepClosingSlash;

      buffer.push(openTag);

      if (keepsWritten) {
        buffer.push(written);
      }
      else {
        if (options.sortAttributes) {
          options.sortAttributes(tag, attrs);
        }

        var parts = [];
        for (var i = attrs.length, isLast = true; --i >= 0;) {
          var normalized = normalizeAttr(attrs[i], attrs, tag, options, markers, toSource);
          if (normalized) {
            parts.unshift(buildAttr(normalized, hasUnarySlash, options, isLast, uidAttr, toWritten));
            isLast = false;
          }
        }
        if (parts.length > 0) {
          buffer.push(' ');
          buffer.push.apply(buffer, parts);
        }
        // start tag must never be omitted if it has any attributes
        else if (optional && optionalStartTags(tag)) {
          optionalStartTag = tag;
        }
      }

      buffer.push(buffer.pop() + (hasUnarySlash ? '/' : '') + '>');

      if (autoGenerated && !options.includeAutoGeneratedTags) {
        removeStartTag();
        optionalStartTag = '';
      }
    },
    end: function(tag, attrs, autoGenerated) {
      if (tag.toLowerCase() === 'svg') {
        options = Object.getPrototypeOf(options);
      }
      tag = options.name(tag);

      // check if current tag is in a whitespace stack
      if (options.collapseWhitespace) {
        if (stackNoTrimWhitespace.length) {
          if (tag === stackNoTrimWhitespace[stackNoTrimWhitespace.length - 1]) {
            stackNoTrimWhitespace.pop();
          }
        }
        else {
          squashTrailingWhitespace('/' + tag);
        }
        if (stackNoCollapseWhitespace.length &&
          tag === stackNoCollapseWhitespace[stackNoCollapseWhitespace.length - 1]) {
          stackNoCollapseWhitespace.pop();
        }
      }

      var lowerTag = tag.toLowerCase();
      // An end tag may close none of them
      if (fallbackDepth && fallbackTags(lowerTag) && fallbackCounts[lowerTag]) {
        fallbackDepth--;
        fallbackCounts[lowerTag]--;
      }

      var isElementEmpty = false;
      if (tag === currentTag) {
        currentTag = '';
        isElementEmpty = !hasChars;
      }

      if (options.removeOptionalTags) {
        // <html>, <head> or <body> may be omitted if the element is empty
        if (isElementEmpty && topLevelTags(optionalStartTag)) {
          removeStartTag();
        }
        optionalStartTag = '';
        // </html> or </body> may be omitted if not followed by comment
        // </head> may be omitted if not followed by space or comment
        // </p> may be omitted if no more content in non-</a> parent
        // except for </dt> or </thead>, end tags may be omitted if no more content in parent element
        if (htmlTags(tag) && optionalEndTag && !trailingTags(optionalEndTag) && (optionalEndTag !== 'p' || !pInlineTags(tag))) {
          removeEndTag();
        }
        optionalEndTag = optionalEndTags(tag) ? tag : '';
      }

      if (options.removeEmptyElements && isElementEmpty && canRemoveElement(tag, attrs)) {
        // remove last "element" from buffer
        removeStartTag();
        optionalStartTag = '';
        optionalEndTag = '';
      }
      else {
        if (autoGenerated && !options.includeAutoGeneratedTags) {
          optionalEndTag = '';
          removed = true;
        }
        else {
          buffer.push('</' + tag + '>');
        }
        charsPrevTag = '/' + tag;
        if (!inlineTags(tag)) {
          currentChars = '';
        }
        else if (isElementEmpty) {
          currentChars += '|';
        }
      }
    },
    chars: function(text, prevTag, nextTag) {
      prevTag = prevTag === '' ? 'comment' : prevTag;
      nextTag = nextTag === '' ? 'comment' : nextTag;
      if (options.decodeEntities && text && !specialContentTags(currentTag)) {
        text = decode(text);
      }
      if (options.collapseWhitespace) {
        if (!stackNoTrimWhitespace.length) {
          if (prevTag === 'comment') {
            var prevComment = buffer[buffer.length - 1];
            if (prevComment.indexOf(uidIgnore) === -1) {
              if (!prevComment) {
                prevTag = charsPrevTag;
              }
              if (buffer.length > 1 && (!prevComment || !options.conservativeCollapse && / $/.test(currentChars))) {
                var charsIndex = buffer.length - 2;
                var charsTrimmed = trimSpaceEnd(buffer[charsIndex]);
                text = buffer[charsIndex].slice(charsTrimmed.length) + text;
                buffer[charsIndex] = charsTrimmed;
                bufferChanged(charsIndex);
              }
            }
          }
          if (prevTag) {
            if (prevTag === '/nobr' || prevTag === 'wbr') {
              if (/^\s/.test(text)) {
                var tagIndex = buffer.length - 1;
                while (tagIndex > 0 && buffer[tagIndex].lastIndexOf('<' + prevTag) !== 0) {
                  tagIndex--;
                }
                trimTrailingWhitespace(tagIndex - 1, 'br');
              }
            }
            else if (inlineTextTags(prevTag.charAt(0) === '/' ? prevTag.slice(1) : prevTag)) {
              text = collapseWhitespace(text, options, /(?:^|\s)$/.test(currentChars));
            }
          }
          if (prevTag || nextTag) {
            text = collapseWhitespaceSmart(text, prevTag, nextTag, options);
          }
          else {
            text = collapseWhitespace(text, options, true, true);
          }
          if (!text && /\s$/.test(currentChars) && prevTag && prevTag.charAt(0) === '/') {
            trimTrailingWhitespace(buffer.length - 1, nextTag);
          }
        }
        if (!stackNoCollapseWhitespace.length && nextTag !== 'html' && !(prevTag && nextTag)) {
          text = collapseWhitespace(text, options, false, false, true);
        }
      }
      if (options.processScripts && specialContentTags(currentTag)) {
        text = processScript(text, options, currentTag, currentAttrs, fallbackDepth > 0, toWritten);
      }
      if (isExecutableScript(currentTag, currentAttrs)) {
        var minifiedJS = options.minifyJS(text);
        // Minifying decodes escapes, which may write an end tag that ends a `noscript` element
        if (!fallbackDepth || typeof minifiedJS !== 'string' || minifiedJS.search(RE_FALLBACK_END) === -1) {
          text = minifiedJS;
        }
      }
      if (isStyleSheet(currentTag, currentAttrs)) {
        var minifiedCSS = options.minifyCSS(text);
        if (!fallbackDepth || typeof minifiedCSS !== 'string' || minifiedCSS.search(RE_FALLBACK_END) === -1) {
          text = minifiedCSS;
        }
      }
      if (options.removeOptionalTags && text) {
        // <html> may be omitted if first thing inside is not comment
        // <body> may be omitted if first thing inside is not space, comment, <meta>, <link>, <script>, <style> or <template>
        if (optionalStartTag === 'html' || optionalStartTag === 'body' && !/^\s/.test(text)) {
          removeStartTag();
        }
        optionalStartTag = '';
        // </html> or </body> may be omitted if not followed by comment
        // </head>, </colgroup> or </caption> may be omitted if not followed by space or comment
        if (compactTags(optionalEndTag) || looseTags(optionalEndTag) && !/^\s/.test(text)) {
          removeEndTag();
        }
        optionalEndTag = '';
      }
      charsPrevTag = /^\s*$/.test(text) ? prevTag : 'comment';
      if (options.decodeEntities && text && !specialContentTags(currentTag)) {
        // Escape any `&` symbols that start either:
        // 1) a legacy named character reference (i.e. one that doesn't end with `;`)
        // 2) or any other character reference (i.e. one that does end with `;`, or a numeric one, which needs none)
        // Note that `&` can be escaped as `&amp`, without the semi-colon.
        // https://mathiasbynens.be/notes/ambiguous-ampersands
        text = text.replace(RE_LEGACY_ENTITIES, '&amp$1').replace(/</g, '&lt;');
      }
      if (uidPattern && options.collapseWhitespace && stackNoTrimWhitespace.length) {
        text = replaceWithSpaceBefore(text, uidPattern, function(match, prefix, index) {
          return ignoredCustomMarkupChunks[+index][0];
        });
      }
      // Only whether there is text so far, and how it ends, counts (`/ $/`, `/\s$/`, `/(?:^|\s)$/`),
      // so its last character stands for it, as testing ever longer text takes quadratic time
      currentChars = (currentChars + text).slice(-1);
      if (text) {
        hasChars = true;
      }
      bufferPush(text);
    },
    // `written` is the markup of a comment that browsers read from what isn't one, to keep as is
    comment: function(text, nonStandard, written) {
      var prefix = nonStandard ? '<!' : '<!--';
      var suffix = nonStandard ? '>' : '-->';
      if (typeof written === 'string') {
        text = options.removeComments ? '' : written;
      }
      else if (isConditionalComment(text)) {
        var cleaned = cleanConditionalComment(text, options);
        // Minifying its content may write an end tag that ends a `noscript` element around it
        text = prefix + (fallbackDepth && cleaned.search(RE_FALLBACK_END) !== -1 ? text : cleaned) + suffix;
      }
      else if (options.removeComments) {
        if (isIgnoredComment(text, options)) {
          text = '<!--' + text + '-->';
        }
        else {
          text = '';
        }
      }
      else {
        text = prefix + text + suffix;
      }
      if (options.removeOptionalTags && text) {
        // preceding comments suppress tag omissions
        optionalStartTag = '';
        optionalEndTag = '';
      }
      // What an `htmlmin:ignore` placeholder holds is written in its place
      var ignored = uidIgnore && text && reIgnorePlaceholder.exec(text);
      bufferPush(text, ignored ? ignoredMarkupChunks[+ignored[1]] : text);
    },
    doctype: function(doctype) {
      buffer.push(options.useShortDoctype ? '<!doctype' +
        (options.removeTagWhitespace ? '' : ' ') + 'html>' :
        collapseWhitespaceAll(doctype));
    },
    // The rest of the input, kept as written where browsers read it in another place than the
    // parser does
    rest: function(text) {
      restKept = true;
      hasChars = true;
      if (options.removeOptionalTags) {
        // What precedes it stays
        optionalStartTag = '';
        optionalEndTag = '';
      }
      bufferPush(options.collapseWhitespace ? text.slice(0, text.length - trailingWhitespace(text).length) + inputEnd : text);
    },
    // An end tag that the parser drops, as browsers do, which leaves nothing in its place
    strayEnd: function() {
      removed = true;
    },
    warn: function(message) {
      options.log('Warning: ' + message);
    }
  });

  if (options.removeOptionalTags) {
    // <html> may be omitted if first thing inside is not comment
    // <head> or <body> may be omitted if empty
    if (topLevelTags(optionalStartTag)) {
      removeStartTag();
    }
    // except for </dt> or </thead>, end tags may be omitted if no more content in parent element
    if (optionalEndTag && !trailingTags(optionalEndTag)) {
      removeEndTag();
    }
  }
  if (options.collapseWhitespace && !restKept) {
    squashTrailingWhitespace('br');
  }

  return joinResultSegments(buffer, options, restKept, uidPattern ? function(str) {
    return replaceWithSpaceBefore(str, uidPattern, function(match, prefix, index, suffix) {
      var chunk = ignoredCustomMarkupChunks[+index][0];
      if (options.collapseWhitespace) {
        if (prefix !== '\t') {
          chunk = prefix + chunk;
        }
        if (suffix !== '\t') {
          chunk += suffix;
        }
        return collapseWhitespace(chunk, {
          preserveLineBreaks: options.preserveLineBreaks,
          conservativeCollapse: !options.trimCustomFragments
        }, /^[ \n\r\t\f]/.test(chunk), /[ \n\r\t\f]$/.test(chunk));
      }
      return chunk;
    });
  } : identity, uidIgnore ? function(str) {
    return str.replace(new RegExp('<!--' + uidIgnore + '([0-9]+)-->', 'g'), function(match, index) {
      return ignoredMarkupChunks[+index];
    });
  } : identity);
}

// `keepsEnd` says whether whitespace at the end stays
function joinResultSegments(results, options, keepsEnd, restoreCustom, restoreIgnore) {
  var str;
  var maxLineLength = options.maxLineLength;
  if (maxLineLength) {
    var line = '', lines = [];
    while (results.length) {
      var len = line.length;
      var end = results[0].indexOf('\n');
      if (end < 0) {
        line += restoreIgnore(restoreCustom(results.shift()));
      }
      else {
        line += restoreIgnore(restoreCustom(results[0].slice(0, end)));
        results[0] = results[0].slice(end + 1);
      }
      if (len > 0 && line.length > maxLineLength) {
        lines.push(line.slice(0, len));
        line = line.slice(len);
      }
      else if (end >= 0) {
        lines.push(line);
        line = '';
      }
    }
    if (line) {
      lines.push(line);
    }
    str = lines.join('\n');
  }
  else {
    str = restoreIgnore(restoreCustom(results.join('')));
  }
  if (!options.collapseWhitespace) {
    return str;
  }
  if (keepsEnd) {
    var end = trailingWhitespace(str);
    return collapseWhitespace(str.slice(0, str.length - end.length), options, true, false) + end;
  }
  return collapseWhitespace(str, options, true, true);
}

exports.minify = function(value, options) {
  var start = Date.now();
  options = processOptions(options || {});
  var result = minify(value, options);
  options.log('minified in: ' + (Date.now() - start) + 'ms');
  return result;
};
