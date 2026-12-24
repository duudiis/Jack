// What a script finds ready inside the sandbox: the records, and the few helpers that are easy to
// get subtly wrong (whole words, accents, rates, a straight-line fit). Plain JavaScript as text,
// because it runs in there and not in Node.

export const PRELUDE = String.raw`
var __out = [];
function __show(v) { return typeof v === 'string' ? v : v === undefined ? 'undefined' : v instanceof Map || v instanceof Set ? JSON.stringify([...v]) : JSON.stringify(v); }
function print() { __out.push(Array.prototype.map.call(arguments, __show).join(' ')); if (__out.length > 5000) throw new Error('printed too much: print a summary, not every line'); }
var console = { log: print, info: print, warn: print, error: print };
(function () {
  var d = JSON.parse(__data);
  delete globalThis.__data;
  globalThis.__alias = d.alias;
  ['now', 'people', 'lines', 'mine', 'events', 'calls', 'topics', 'facts'].forEach(function (k) { if (d[k]) globalThis[k] = d[k]; });
})();

var __ascii = /^[\x00-\x7f]*$/;
function flat(s) { s = String(s == null ? '' : s).toLowerCase(); return __ascii.test(s) ? s : s.normalize('NFD').replace(/[\u0300-\u036f]/g, ''); }
function words(s) { return String(s == null ? '' : s).toLowerCase().match(/[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*/gu) || []; }

var __res = {};
function __re(terms) {
  var list = [].concat.apply([], terms).map(function (t) { return flat(t).trim(); }).filter(Boolean);
  var key = list.join('|');
  return __res[key] || (__res[key] = new RegExp('(?<![a-z0-9])(?:' + list.sort(function (a, b) { return b.length - a.length; }).map(function (t) { return t.replace(/[.*+?^$` + '{}' + String.raw`()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+'); }).join('|') + ')(?![a-z0-9])', 'g'));
}
function times(s) { var m = flat(s).match(__re([].slice.call(arguments, 1))); return m ? m.length : 0; }
function has() { return times.apply(null, arguments) > 0; }

function person(name) {
  var want = flat(name).trim(), all = Object.keys(__alias);
  var hit = all.find(function (n) { return n === name; }) || all.find(function (n) { return flat(n) === want; }) || all.find(function (n) { return flat(n).split(/\s+/)[0] === want; });
  if (!hit) throw new Error('nobody called "' + name + '". People: ' + people.map(function (p) { return p.name; }).join(', '));
  return __alias[hit];
}

function __by(f) { return typeof f === 'function' ? f : f === undefined ? function (x) { return x; } : function (x) { return x[f]; }; }
function count(list, f) {
  var m = new Map(), by = __by(f);
  for (var x of list) for (var k of [].concat(by(x))) if (k !== undefined && k !== null) m.set(k, (m.get(k) || 0) + 1);
  return [...m].sort(function (a, b) { return b[1] - a[1]; });
}
function group(list, f) {
  var out = {}, by = __by(f);
  for (var x of list) for (var k of [].concat(by(x))) (Object.prototype.hasOwnProperty.call(out, k) ? out[k] : (out[k] = [])).push(x);
  return out;
}
function sum(a, f) { var by = __by(f), t = 0; for (var x of a) t += Number(by(x)) || 0; return t; }
function mean(a, f) { return a.length ? sum(a, f) / a.length : 0; }
function median(a, f) { var s = a.map(__by(f)).sort(function (x, y) { return x - y; }), h = s.length >> 1; return !s.length ? 0 : s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2; }
function stdev(a, f) { var v = a.map(__by(f)), m = mean(v); return v.length > 1 ? Math.sqrt(sum(v.map(function (x) { return (x - m) * (x - m); })) / (v.length - 1)) : 0; }
function round(n, digits) { var p = Math.pow(10, digits === undefined ? 1 : digits); return Math.round(n * p) / p; }
function linreg(xs, ys) {
  var mx = mean(xs), my = mean(ys), sxy = 0, sxx = 0, syy = 0;
  xs.forEach(function (x, i) { sxy += (x - mx) * (ys[i] - my); sxx += (x - mx) * (x - mx); syy += (ys[i] - my) * (ys[i] - my); });
  var slope = sxx ? sxy / sxx : 0;
  return { slope: slope, intercept: my - slope * mx, r2: sxx && syy ? (sxy * sxy) / (sxx * syy) : 0 };
}

// words that say nothing about a person: articles, pronouns, prepositions, the commonest verbs
var COMMON = new Set(('a o as os um uma uns umas de do da dos das no na nos nas em com sem por pra pro pras pros para pelo pela ao aos à às e ou mas que se como quando onde quem qual quais porque por quê porquê ' +
  'eu tu ele ela eles elas nós vocês você voce vc cê a gente gente me te lhe mim ti meu minha meus minhas teu tua teus tuas seu sua seus suas dele dela deles delas nosso nossa ' +
  'esse essa esses essas este esta isso isto aquele aquela aquilo aqui aí ali lá é era foi ser são sou seja tá tô tão está estou estava tava tinha tem ter tenho têm vai vou vão ir indo faz fazer fiz fez pode ' +
  'não nao sim já só também muito muita mais menos bem então assim ainda agora hoje depois antes até tudo nada todo toda todos todas algum alguma outro outra coisa ' +
  'i you he she it we they me him her us them my your his its our their the an and or but of to in on at for with from by is are was were be been am do does did have has had this that these those not no yes so if as ' +
  "what who when where how why can could will would just").split(/\s+/));
`;
