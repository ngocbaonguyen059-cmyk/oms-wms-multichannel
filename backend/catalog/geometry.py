"""Server-side floor containment and collision checks; drawing data stays separate from bins."""
import math
from identity.errors import IdentityError


def measured_size(cells, dimensions, unit):
    groups = {}
    for x,y in cells:
        for neighbor, edge, direction in [((x,y-1),(x,y,x+1,y),0),((x+1,y),(x+1,y,x+1,y+1),1),((x,y+1),(x+1,y+1,x,y+1),2),((x-1,y),(x,y+1,x,y),3)]:
            if neighbor not in cells:
                groups.setdefault((direction, edge[1] if direction%2==0 else edge[0]),[]).append(edge)
    edges = {}
    for (direction,_), group in groups.items():
        group.sort(key=lambda e:e[0] if direction%2==0 else e[1], reverse=direction>=2)
        merged=[]
        for e in group:
            if merged and merged[-1][2:]==e[:2]: merged[-1]=merged[-1][:2]+e[2:]
            else: merged.append(e)
        for e in merged: edges['e_'+'_'.join(map(str,e))]=e
    measured=set();ratios=[];axes=set();numerator=denominator=0
    for d in dimensions:
        key=d['edgeId'];e=edges.get(key)
        if e is None or key in measured or ('visible' in d and type(d['visible']) is not bool): raise ValueError()
        measured.add(key);axes.add(e[1]==e[3])
        length=abs(e[2]-e[0])+abs(e[3]-e[1]);value=d['value']*(.3048 if unit=='ft' else 1)
        ratios.append(value/length);numerator+=value*length;denominator+=length**2
    rectangle=len(edges)==4 and len(cells)==(max(x for x,y in cells)-min(x for x,y in cells)+1)*(max(y for x,y in cells)-min(y for x,y in cells)+1)
    if not ratios or (rectangle and len(axes)!=2) or (not rectangle and len(measured)!=len(edges)):raise ValueError()
    if max(ratios)-min(ratios)>max(ratios)*.001+1e-8:raise ValueError()
    return numerator/denominator


def check_geometry(project):
    def fail(message):
        raise IdentityError('INVALID_GEOMETRY', message)
    for floor in project['floors']:
        shape = floor.get('shape')
        outline = floor.get('outline')
        cells = None
        if shape:
            try:
                size = shape['cellSize']; ox = shape['origin']['x']; oy = shape['origin']['y']
                if not all(type(v) in (int,float) and math.isfinite(v) for v in [size,ox,oy]) or not .01 <= size <= 1000: raise ValueError()
                cells = {tuple(c) for c in shape['cells']}
                if not 1 <= len(cells) <= 10000 or len(cells) != len(shape['cells']): raise ValueError()
                if any(len(c)!=2 or any(type(v) is not int or not 0<=v<100 for v in c) for c in cells): raise ValueError()
                if shape['displayUnit'] not in ('m','ft') or not isinstance(shape['dimensions'],list): raise ValueError()
                if any(not isinstance(d,dict) or not isinstance(d.get('edgeId'),str) or type(d.get('value')) not in (int,float) or not math.isfinite(d['value']) or d['value']<=0 for d in shape['dimensions']): raise ValueError()
                calibrated=measured_size(cells,shape['dimensions'],shape['displayUnit'])
                if abs(calibrated-size)>max(calibrated,size)*.001+1e-8 or abs(ox)>1000000 or abs(oy)>1000000: raise ValueError()
            except (KeyError,TypeError,ValueError): fail('Invalid floor cells or dimensions.')
        elif outline is not None:
            if not isinstance(outline,list) or not 3<=len(outline)<=40 or any(not isinstance(p,list) or len(p)!=2 or any(type(v) not in (int,float) or not math.isfinite(v) for v in p) for p in outline): fail('Invalid floor outline.')
            if any(not 0<=x<=floor['width'] or not 0<=y<=floor['height'] for x,y in outline):fail('Outline corners must fit the floor dimensions.')
            if abs(sum(a[0]*b[1]-b[0]*a[1] for a,b in zip(outline,outline[1:]+outline[:1])))/2<1:fail('Floor area must be at least one square metre.')
            def cross(a,b,c):return (b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0])
            for i,a in enumerate(outline):
                b=outline[(i+1)%len(outline)]
                for j in range(i+2,len(outline)):
                    if i==0 and j==len(outline)-1:continue
                    c=outline[j];d=outline[(j+1)%len(outline)]
                    if cross(a,b,c)*cross(a,b,d)<=0 and cross(c,d,a)*cross(c,d,b)<=0 and max(a[0],b[0])>=min(c[0],d[0]) and max(c[0],d[0])>=min(a[0],b[0]) and max(a[1],b[1])>=min(c[1],d[1]) and max(c[1],d[1])>=min(a[1],b[1]):fail('Floor outline edges cannot cross.')

        def inside(x,y):
            points = outline or [[0,0],[floor['width'],0],[floor['width'],floor['height']],[0,floor['height']]]
            result=False
            for a,b in zip(points,points[1:]+points[:1]):
                cross=(x-a[0])*(b[1]-a[1])-(y-a[1])*(b[0]-a[0])
                if abs(cross)<1e-8 and min(a[0],b[0])-1e-8<=x<=max(a[0],b[0])+1e-8 and min(a[1],b[1])-1e-8<=y<=max(a[1],b[1])+1e-8:return True
                if (a[1]>y)!=(b[1]>y) and x<(b[0]-a[0])*(y-a[1])/(b[1]-a[1])+a[0]:result=not result
            return result

        for item in floor['items']:
            x,y,w,h=[item[k] for k in ['x','y','width','height']]
            if cells is not None:
                x0=math.floor((x-ox)/size+1e-8);x1=math.ceil((x+w-ox)/size-1e-8)
                y0=math.floor((y-oy)/size+1e-8);y1=math.ceil((y+h-oy)/size-1e-8)
                valid=0<=x0<x1<=100 and 0<=y0<y1<=100 and all((cx,cy) in cells for cx in range(x0,x1) for cy in range(y0,y1))
            else:
                # Split rectangle edges at polygon vertices; catches concave notches.
                xs=sorted({x,x+w,*[p[0] for p in (outline or []) if x<p[0]<x+w]})
                ys=sorted({y,y+h,*[p[1] for p in (outline or []) if y<p[1]<y+h]})
                xs += [(a+b)/2 for a,b in zip(xs,xs[1:])];ys += [(a+b)/2 for a,b in zip(ys,ys[1:])]
                valid=all(inside(px,py) for px in xs for py in ys)
            if not valid:fail(f'{item["code"]} must stay inside the floor.')
        solid={'rack','office','obstacle'};clear={'aisle','staging','receiving','dispatch'}
        for index,a in enumerate(floor['items']):
            for b in floor['items'][index+1:]:
                at,bt=a['type'],b['type']
                collision=(at in solid and bt in solid) or (at=='rack' and bt in clear) or (bt=='rack' and at in clear)
                if collision and a['x']<b['x']+b['width']-1e-8 and a['x']+a['width']>b['x']+1e-8 and a['y']<b['y']+b['height']-1e-8 and a['y']+a['height']>b['y']+1e-8:fail(f'{a["code"]} overlaps {b["code"]}.')
