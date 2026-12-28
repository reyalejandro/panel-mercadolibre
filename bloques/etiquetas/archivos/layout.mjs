// El papel va siempre vertical, como lo toma el teléfono; las que giran son las etiquetas, si así salen más grandes.
export const A4={width:595.275590551,height:841.88976378};
export const MM=72/25.4;

export function layout(labels,perSheet,{columns=0,rows=0,margin=5,gap=3}={}){
  if(!Number.isInteger(perSheet)||perSheet<1||perSheet>20)throw Error('Elegí entre 1 y 20 etiquetas por hoja.');
  if(!Array.isArray(labels)||labels.length>200||labels.some(l=>!Number.isFinite(l.width)||!Number.isFinite(l.height)||l.width<=0||l.height<=0))throw Error('Dimensiones de etiquetas inválidas.');
  if(!Number.isInteger(columns)||columns<0||columns>perSheet||!Number.isInteger(rows)||rows<0||rows>perSheet||(rows&&columns&&rows*columns<perSheet)||!Number.isFinite(margin)||margin<3||margin>20||!Number.isFinite(gap)||gap<2||gap>20)throw Error('Distribución inválida.');
  const m=margin*MM,g=gap*MM;
  const candidates=columns?[columns]:rows?[Math.ceil(perSheet/rows)]:Array.from({length:perSheet},(_,i)=>i+1);
  const sizes=c=>{const rowCount=rows||Math.ceil(perSheet/c);return {rows:rowCount,cw:(A4.width-2*m-(c-1)*g)/c,ch:(A4.height-2*m-(rowCount-1)*g)/rowCount};};
  const fit=(label,cw,ch)=>{
    const straight=Math.min(1,cw/label.width,ch/label.height),turned=Math.min(1,cw/label.height,ch/label.width);
    return turned>straight+1e-9?{scale:turned,turn:90}:{scale:straight,turn:0};
  };
  const score=c=>{const {cw,ch}=sizes(c);return labels.length?Math.min(...labels.map(l=>fit(l,cw,ch).scale)):0;};
  const cols=candidates.reduce((best,c)=>score(c)>score(best)+1e-9?c:best,candidates[0]);
  const {rows:rowCount,cw,ch}=sizes(cols);
  const pages=[];
  labels.forEach((label,i)=>{
    const sheet=Math.floor(i/perSheet),slot=i%perSheet,row=Math.floor(slot/cols),col=slot%cols;
    const {scale,turn}=fit(label,cw,ch),width=(turn?label.height:label.width)*scale,height=(turn?label.width:label.height)*scale;
    (pages[sheet]??=[]).push({label,index:i,scale,turn,width,height,x:m+col*(cw+g)+(cw-width)/2,y:A4.height-m-row*(ch+g)-(ch-height)/2-height});
  });
  return {pages,columns:cols,rows:rowCount,perSheet,minScale:labels.length?Math.min(...pages.flat().map(p=>p.scale)):1};
}
