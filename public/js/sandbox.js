// A page the model wrote is shown in a frame with no address of its own ("sandboxed"), so nothing in it can reach
// Hearth or the user's data. In such a frame the browser refuses localStorage, sessionStorage and cookies outright:
// the very first line that touches them throws, and the page stops. Games keep their best score there, so two of
// the first three games in a real chat (November 2026) never started in the preview, and the model, asked why,
// rewrote them again and again.
// So the page gets storage that works but lives only as long as the page is open. Nothing is kept on the computer.
// The saved or downloaded file is not changed: opened on its own, it has the browser's real storage.

const SHIM =
  '<script>(function(){' +
  'function mem(){var d={};return{' +
  'getItem:function(k){k=String(k);return Object.prototype.hasOwnProperty.call(d,k)?d[k]:null},' +
  'setItem:function(k,v){d[String(k)]=String(v)},' +
  'removeItem:function(k){delete d[String(k)]},' +
  'clear:function(){d={}},' +
  'key:function(i){return Object.keys(d)[i]||null},' +
  'get length(){return Object.keys(d).length}}}' +
  '["localStorage","sessionStorage"].forEach(function(n){try{window[n].length}catch(e){try{Object.defineProperty(window,n,{value:mem(),configurable:true})}catch(e2){}}});' +
  'try{document.cookie}catch(e){try{Object.defineProperty(document,"cookie",{get:function(){return""},set:function(){},configurable:true})}catch(e2){}}' +
  '})()</script>';

/** The page as it goes into a sandboxed frame: with stand-in storage, put in before any of the page's own scripts. */
export function sandboxDoc(doc) {
  const s = String(doc ?? '');
  if (!/<script[\s>]/i.test(s) && !/\son\w+\s*=/i.test(s)) return s; // nothing in it runs
  const at = /<head(\s[^>]*)?>/i.exec(s) || /<html(\s[^>]*)?>/i.exec(s) || /<!doctype[^>]*>/i.exec(s);
  if (!at) return SHIM + s;
  const i = at.index + at[0].length;
  return s.slice(0, i) + SHIM + s.slice(i);
}
