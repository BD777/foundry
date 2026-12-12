import { preferenceKey } from "./locale-preference";

/**
 * An inline script for index.html: when the interface will start in Chinese,
 * the zh-CN chunk (not part of the entry) downloads beside the entry instead
 * of after it. It applies locale-preference.ts's rule in plain ES5, since it
 * runs before any app code: a remembered choice wins, else the first browser
 * language that is Chinese or English, else English. test/i18n.test.mjs holds
 * the two to the same answers.
 */
export function localePreloadScript(hrefs: readonly string[]): string {
  return `(function(){try{
var stored=null;
try{stored=window.localStorage.getItem(${JSON.stringify(preferenceKey)})}catch(e){}
var locale="en";
if(stored==="zh-CN"||stored==="en"){locale=stored}else{
var languages=navigator.languages||[];
for(var i=0;i<languages.length;i++){
if(/^zh\\b/i.test(languages[i])){locale="zh-CN";break}
if(/^en\\b/i.test(languages[i])){break}}}
if(locale!=="zh-CN")return;
var hrefs=${JSON.stringify(hrefs)};
for(var j=0;j<hrefs.length;j++){
var link=document.createElement("link");
link.rel="modulepreload";link.href=hrefs[j];document.head.appendChild(link)}
}catch(e){}})();`;
}
