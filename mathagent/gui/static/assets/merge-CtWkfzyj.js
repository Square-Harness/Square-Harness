import{n as e}from"./rolldown-runtime-hePW80VL.js";import{i as t}from"./dist-C2yJOU_2.js";var n=55296;function r(e,r){let i=new Map,a=e=>{let t=[];for(let n of e){let e=i.get(n);e===void 0&&i.set(n,e=i.size),t.push(String.fromCharCode(e))}return t.join(``)},o=a(e),s=a(r);return i.size>n?null:t(o,s,{scanLimit:500}).map(({fromA:e,toA:t,fromB:n,toB:i})=>({from:e,to:t,lines:r.slice(n,i)}))}function i({before:e,now:t,blocks:n},i){let a={before:e,line:e=>e};if(i===t)return a;let o=r(t.split(`
`),i.split(`
`));if(!o)return a;let s=e.split(`
`).map((e,t)=>[e,t]),c=0,l=0,u=0;for(let{from:e,to:t,lines:r}of o){for(;u<n.length&&n[u].b.to<=e&&(n[u].b.from!==n[u].b.to||n[u].b.to!==e||e!==t);){let{a:e,b:t}=n[u++];c+=e.to-e.from-(t.to-t.from)}let i=n[u];i&&(e===t?i.b.from<e||i.b.from===i.b.to&&i.b.from===e:i.b.from<t)||(s.splice(e+c+l,t-e,...r.map(e=>[e,null])),l+=r.length-(t-e))}return{before:s.map(([e])=>e).join(`
`),line:e=>s[e]?.[1]??null}}var a=e({merge:()=>s,merged:()=>o}),o=new Set;function s(e,t,n){let i=e.split(`
`),a=r(i,t.split(`
`)),o=r(i,n.split(`
`));if(!a||!o)return null;let s=[],c=0,l=0,u=0,d=0;for(;u<a.length||d<o.length;){let e=Math.min(a[u]?.from??1/0,o[d]?.from??1/0),t=[],n=[],r=e;for(;;)if(u<a.length&&a[u].from<=r)r=Math.max(r,a[u].to),t.push(a[u++]);else if(d<o.length&&o[d].from<=r)r=Math.max(r,o[d].to),n.push(o[d++]);else break;let f=t=>{let n=[],a=e;for(let e of t)n.push(...i.slice(a,e.from),...e.lines),a=e.to;return[...n,...i.slice(a,r)]},p=f(t),m=f(n);s.push(...i.slice(c,e)),!n.length||p.join(`
`)===m.join(`
`)&&p.length===m.length?s.push(...p):t.length?(s.push(`<<<<<<< Your text`,...p,`=======`,...m,`>>>>>>> On disk`),l++):s.push(...m),c=r}return{text:[...s,...i.slice(c)].join(`
`),conflicts:l}}export{i,a as n,o as r,s as t};