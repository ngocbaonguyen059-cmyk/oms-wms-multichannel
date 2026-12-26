import { TYPES, esc } from './model.js';
import { shapePath, shapeBounds, boundaryEdges } from './floor-grid.js';

// Screen-pixel selection strokes never expand with the floor's world scale.
export function selectionRing(x,y,width,height,active=true) {
  if(!active)return '';
  return `<g class="selection-ring" pointer-events="none" aria-hidden="true"><rect x="${x}" y="${y}" width="${width}" height="${height}" rx=".12" fill="none" stroke="#20bfa0" stroke-opacity=".3" stroke-width="5" vector-effect="non-scaling-stroke"/><rect x="${x}" y="${y}" width="${width}" height="${height}" rx=".12" fill="none" stroke="#069779" stroke-width="1.5" vector-effect="non-scaling-stroke"/></g>`;
}
export function renderFloorScene(floor, { selectedId=null, interactive=true, preview=false, grid=true, points=[], tool='select', dashboard=false, rackContent=null, viewport=null }={}) {
  const bounds=floor.shape?shapeBounds(floor.shape):{x:0,y:0,width:floor.width,height:floor.height};
  const polygon=(floor.outline||[[0,0],[floor.width,0],[floor.width,floor.height],[0,floor.height]]).map(p=>p.join(',')).join(' ');
  const outline=floor.shape?`<path d="${shapePath(floor.shape)}" fill-rule="evenodd"`:`<polygon points="${polygon}"`;
  const step=floor.shape?.cellSize||1;
  const visibleStep=viewport?step*Math.max(1,2**Math.ceil(Math.log2(viewport.w/step/160))):step;
  const gridDef=`<defs><pattern id="meter-grid" width="${visibleStep}" height="${visibleStep}" patternUnits="userSpaceOnUse" x="${floor.shape?.origin.x||0}" y="${floor.shape?.origin.y||0}"><path d="M${visibleStep} 0H0V${visibleStep}" fill="none" stroke="#cad8e2" stroke-width=".65" vector-effect="non-scaling-stroke"/></pattern></defs>`;
  const background=grid&&viewport?`<rect x="${viewport.x}" y="${viewport.y}" width="${viewport.w}" height="${viewport.h}" fill="url(#meter-grid)" pointer-events="none"/>`:'';
  const ordered=[...floor.items].sort((a,b)=>(a.type==='zone'?-2:a.type==='aisle'?-1:0)-(b.type==='zone'?-2:b.type==='aisle'?-1:0));
  const nodes=ordered.map(i=>{
    const m=TYPES[i.type],sel=selectedId===i.id&&interactive,vertical=i.rotation%180!==0;
    const custom=i.type==='rack'&&rackContent?rackContent(i):null;
    const parts=i.type==='rack'?Array.from({length:i.bays-1},(_,n)=>vertical?`<line x1="0" x2="${i.width}" y1="${i.height*(n+1)/i.bays}" y2="${i.height*(n+1)/i.bays}"/>`:`<line y1="0" y2="${i.height}" x1="${i.width*(n+1)/i.bays}" x2="${i.width*(n+1)/i.bays}"/>`).join(''):'';
    const fs=Math.max(.42,Math.min(.85,i.width/Math.max(8,i.code.length)*1.3,i.height*.33));
    const label=i.type==='zone'?`<text x=".7" y="1.35" fill="${m.color}" font-size=".72" font-weight="700">${esc(i.code)} · ${esc(i.name)}</text>`:`<text x="${i.width/2}" y="${i.height/2}" text-anchor="middle" dominant-baseline="central" font-size="${fs}" font-weight="700" fill="${m.color}" paint-order="stroke" stroke="${m.fill}" stroke-width=".22">${esc(i.code)}</text>`;
    return `<g ${interactive?`${dashboard?'data-layout-item':'data-node'}="${i.id}" role="${custom!==null?'group':'button'}" ${dashboard&&custom===null?'tabindex="0"':''} aria-label="${esc(i.code)}: ${esc(i.name)}"`:''} transform="translate(${i.x} ${i.y})" class="map-item ${sel?'selected':''}" style="cursor:${dashboard||preview?'pointer':tool==='pan'?'grab':'move'}"><title>${esc(i.code)} · ${esc(i.name)} · ${i.width} × ${i.height} m</title><rect class="element-body" width="${i.width}" height="${i.height}" rx="${i.type==='obstacle'?0:.24}" fill="${m.fill}" stroke="${m.color}" stroke-width="1" vector-effect="non-scaling-stroke" ${['zone','aisle','staging'].includes(i.type)?'stroke-dasharray="3 2"':''}/>${custom!==null?custom:`${i.type==='rack'?`<g stroke="${m.color}" stroke-width=".06">${parts}</g>`:''}${label}`}${selectionRing(0,0,i.width,i.height,sel)}${sel&&!preview&&!dashboard?`<rect class="resize-handle" data-resize="${i.id}" x="${i.width-.35}" y="${i.height-.35}" width=".7" height=".7" rx=".08" fill="#087f68" stroke="white" stroke-width="1" vector-effect="non-scaling-stroke" style="cursor:nwse-resize"/>`:''}</g>`;
  }).join('');
  let dimensions='';
  if(floor.shape){
    const shape=floor.shape,size=Math.max(bounds.width,bounds.height)/75;
    const edges=new Map(boundaryEdges(shape.cells).map(e=>[e.id,e]));
    dimensions=shape.dimensions.filter(d=>d.visible!==false).map(d=>{const e=edges.get(d.edgeId);if(!e)return '';const x=shape.origin.x+(e.x1+e.x2)/2*shape.cellSize,y=shape.origin.y+(e.y1+e.y2)/2*shape.cellSize;return `<text x="${x}" y="${y-size*.7}" text-anchor="middle" font-size="${size}" fill="#244d66" paint-order="stroke" stroke="#fff" stroke-width="${size*.2}" data-dimension="${esc(e.id)}">${Number(d.value.toFixed(3))} ${shape.displayUnit}</text>`;}).join('');
  }else dimensions=`<text x="${floor.width/2}" y="-2.8" fill="#536d82" text-anchor="middle" font-size=".85">${floor.width} m</text><text transform="translate(-2.7 ${floor.height/2}) rotate(-90)" fill="#536d82" text-anchor="middle" font-size=".85">${floor.height} m</text>`;
  return `${gridDef}${background}${outline} fill="#f8fcfa" stroke="#25836c" stroke-width="2" vector-effect="non-scaling-stroke"/>${grid?`${outline} fill="url(#meter-grid)" stroke="none"/>`:''}<g font-family="Arial,sans-serif">${nodes}${dimensions}</g>${points.length&&interactive?`<polyline points="${points.map(p=>p.join(',')).join(' ')}" fill="#12a78322" stroke="#087f68" stroke-width=".18"/>`:''}`;
}
