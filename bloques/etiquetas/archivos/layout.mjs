export const A4={width:841.88976378,height:595.275590551};
export const MM=72/25.4;

// Hoja horizontal o vertical: la que deja las etiquetas más grandes; si da igual, la que gira menos; si empatan, horizontal.
export function layout(labels,perSheet,settings){
  const [horizontal,vertical]=[A4,{width:A4.height,height:A4.width}].map(sheet=>arrange(labels,perSheet,settings,sheet));
  const turned=p=>p.pages.flat().filter(l=>l.turn).length,gain=vertical.minScale-horizontal.minScale;
  return gain>1e-3||(gain>-1e-3&&turned(vertical)<turned(horizontal))?vertical:horizontal;
}

function arrange(labels,perSheet,{columns=0,rows=0,margin=5,gap=3}={},sheet){
  if(!Number.isInteger(perSheet)||perSheet<1||perSheet>20)throw Error('Elegí entre 1 y 20 etiquetas por hoja.');
  if(!Array.isArray(labels)||labels.length>200||labels.some(l=>!Number.isFinite(l.width)||!Number.isFinite(l.height)||l.width<=0||l.height<=0))throw Error('Dimensiones de etiquetas inválidas.');
  if(!Number.isInteger(columns)||columns<0||columns>perSheet||!Number.isInteger(rows)||rows<0||rows>perSheet||(rows&&columns&&rows*columns<perSheet)||!Number.isFinite(margin)||margin<3||margin>20||!Number.isFinite(gap)||gap<2||gap>20)throw Error('Distribución inválida.');
  const m=margin*MM,g=gap*MM;
  const candidates=columns?[columns]:rows?[Math.ceil(perSheet/rows)]:Array.from({length:Math.min(5,perSheet)},(_,i)=>i+1);
  const sizes=c=>{const rowCount=rows||Math.ceil(perSheet/c);return {rows:rowCount,cw:(sheet.width-2*m-(c-1)*g)/c,ch:(sheet.height-2*m-(rowCount-1)*g)/rowCount};};
  const fit=(label,cw,ch)=>{
    const straight=Math.min(1,cw/label.width,ch/label.height),turned=Math.min(1,cw/label.height,ch/label.width);
    return turned>straight+1e-9?{scale:turned,turn:90}:{scale:straight,turn:0};
  };
  const score=c=>{const {cw,ch}=sizes(c);return labels.length?Math.min(...labels.map(l=>fit(l,cw,ch).scale)):0;};
  const cols=candidates.reduce((best,c)=>score(c)>score(best)+1e-9?c:best,candidates[0]);
  const {rows:rowCount,cw,ch}=sizes(cols);
  const pages=[];
  labels.forEach((label,i)=>{
    const page=Math.floor(i/perSheet),slot=i%perSheet,row=Math.floor(slot/cols),col=slot%cols;
    const {scale,turn}=fit(label,cw,ch),width=(turn?label.height:label.width)*scale,height=(turn?label.width:label.height)*scale;
    (pages[page]??=[]).push({label,index:i,scale,turn,width,height,x:m+col*(cw+g)+(cw-width)/2,y:sheet.height-m-row*(ch+g)-(ch-height)/2-height});
  });
  return {pages,sheet,columns:cols,rows:rowCount,perSheet,minScale:labels.length?Math.min(...pages.flat().map(p=>p.scale)):1};
}
