import type { UIEvent } from "react";

type Line = {text:string; number:number};
type Row = {before?:Line;after?:Line;changed:boolean};

export function alignRules(before:string, after:string):Row[] {
  const left=before?before.split("\n"):[];
  const right=after?after.split("\n"):[];
  const rows:Row[]=[];
  let i=0,j=0;
  const pair=(changed:boolean)=>({before:{text:left[i],number:++i},after:{text:right[j],number:++j},changed});
  while(i<left.length&&j<right.length&&left[i]===right[j]) rows.push(pair(false));
  let n=left.length,m=right.length;
  while(n>i&&m>j&&left[n-1]===right[m-1]) {n--;m--;}
  let startI=i,startJ=j;
  const flush=()=>{
    while(startI<i||startJ<j) rows.push({
      before:startI<i?{text:left[startI],number:++startI}:undefined,
      after:startJ<j?{text:right[startJ],number:++startJ}:undefined,
      changed:true,
    });
  };
  if((n-i+1)*(m-j+1)<=2_000_000) {
    const offsetI=i,offsetJ=j;
    const dp=Array.from({length:n-i+1},()=>new Uint32Array(m-j+1));
    for(let a=n-1;a>=i;a--) for(let b=m-1;b>=j;b--){
      const x=a-offsetI,y=b-offsetJ;
      dp[x][y]=left[a]===right[b]?dp[x+1][y+1]+1:Math.max(dp[x+1][y],dp[x][y+1]);
    }
    while(i<n||j<m){
      if(i<n&&j<m&&left[i]===right[j]){
        flush();rows.push(pair(false));startI=i;startJ=j;
      }else if(i<n&&(j===m||dp[i-offsetI+1][j-offsetJ]>=dp[i-offsetI][j-offsetJ+1]))i++;
      else j++;
    }
  } else {i=n;j=m;}
  flush();
  while(i<left.length&&j<right.length) rows.push(pair(false));
  return rows;
}

export function RuleDiff({before,after}:{before:string;after:string}) {
  const rows=alignRules(before,after);
  function scroll(event:UIEvent<HTMLDivElement>) {
    const pane=event.currentTarget;
    const other=pane.parentElement?.parentElement?.querySelector<HTMLDivElement>(pane.classList.contains("ai-diff-before")?".ai-diff-after":".ai-diff-before");
    if(other&&Math.abs(other.scrollTop-pane.scrollTop)>1) other.scrollTop=pane.scrollTop;
  }
  return <div className="ai-diff">
    {(["before","after"] as const).map(side=><section key={side}>
      <h3>{side==="before"?"변경 전":"변경 후"}</h3>
      <div className={"ai-diff-pane ai-diff-"+side} aria-label={side==="before"?"변경 전 규칙":"변경 후 규칙"} tabIndex={0} onScroll={scroll}>
        {rows.map((row,index)=>{
          const line=row[side];
          return <div className="ai-diff-line" key={index} data-change={!line?"gap":row.changed?side:undefined}>
            <span className="ai-diff-number" aria-hidden="true">{line?.number}</span>
            <span aria-hidden="true" className="ai-diff-marker">{line&&row.changed?(side==="before"?"−":"+"):""}</span>
            <span>{line?.text}</span>
          </div>;
        })}
      </div>
    </section>)}
  </div>;
}
