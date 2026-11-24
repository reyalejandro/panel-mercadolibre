// Split only along blank gutters; never treat a physical label as an arbitrary page row.
export function regions(data,width,height,{count=0,direction='auto'}={}){
  if(![0,1,2,3].includes(count)||!['auto','rows','columns'].includes(direction))throw Error('Formato de PDF original inválido.');
  const xs=new Uint32Array(width),ys=new Uint32Array(height);
  for(let y=0;y<height;y++)for(let x=0;x<width;x++){const p=(y*width+x)*4;if(data[p+3]>20&&Math.min(data[p],data[p+1],data[p+2])<230){xs[x]++;ys[y]++;}}
  const axis=direction==='auto'?(width>height?'columns':'rows'):direction;
  function cuts(n,orientation,strict){
    const projection=orientation==='columns'?xs:ys,length=projection.length,parts=[0];
    for(let i=1;i<n;i++){
      const target=length*i/n,radius=Math.floor(length/n*.12);let best=Math.round(target);
      for(let j=Math.max(parts.at(-1)+1,Math.floor(target-radius));j<Math.min(length,Math.ceil(target+radius));j++){
        if(projection[j]<projection[best]||(projection[j]===projection[best]&&Math.abs(j-target)<Math.abs(best-target)))best=j;
      }
      if(strict&&projection[best]>0)return null;
      parts.push(best);
    }
    parts.push(length);return parts.slice(0,-1).map((start,i)=>orientation==='columns'?{left:start,right:parts[i+1],top:0,bottom:height}:{left:0,right:width,top:start,bottom:parts[i+1]});
  }
  let result;
  if(count)result=cuts(count,axis,count!==1);
  else for(const orientation of [axis,axis==='columns'?'rows':'columns']){
    for(const n of [3,2]){
      const possible=cuts(n,orientation,true);
      // The last source page can leave one slot blank without joining its occupied neighbors.
      const occupied=possible?.filter(r=>{let ink=0;for(let y=r.top;y<r.bottom;y++)for(let x=r.left;x<r.right;x++){const p=(y*width+x)*4;if(data[p+3]>20&&Math.min(data[p],data[p+1],data[p+2])<230)ink++;}return ink>100;});
      if(occupied?.length>=2){result=occupied;break;}
    }
    if(result)break;
  }
  if(!result){if(count>1)throw Error('No hay separación segura entre las etiquetas. Cambiá Filas/Columnas o usá Detección automática; no se cortó el contenido.');result=[{left:0,right:width,top:0,bottom:height}];}
  return result;
}

export function nativeGuideTop(data,width,height,bounds){
  const rows=[];
  for(let y=Math.ceil(bounds.top+(bounds.bottom-bounds.top)*.12);y<bounds.top+(bounds.bottom-bounds.top)*.45;y++){
    let ink=0;for(let x=bounds.left;x<bounds.right;x++){const p=(y*width+x)*4;if(Math.min(data[p],data[p+1],data[p+2])<230)ink++;}
    if(ink>(bounds.right-bounds.left)*.65&&(rows.length===0||y>rows.at(-1)+2))rows.push(y);
  }
  for(let i=1;i<rows.length;i++)if(rows[i]-rows[i-1]>=3&&rows[i]-rows[i-1]<=14)return Math.floor((rows[i]+rows[i-1])/2);
  return null;
}
