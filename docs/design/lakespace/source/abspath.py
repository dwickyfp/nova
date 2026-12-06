import re, json
ARGS={'M':2,'L':2,'H':1,'V':1,'C':6,'S':4,'Q':4,'T':2,'A':7,'Z':0}
def tok(d):
    for m in re.finditer(r'[MmLlHhVvCcSsQqTtAaZz]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?', d):
        yield m.group()
NUM=re.compile(r'[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?')
def absolute(d):
    p=0; out=[]; cx=cy=sx=sy=0; cmd=None
    def skip():
        nonlocal p
        while p<len(d) and d[p] in ' ,\n\t': p+=1
    def num(flag=False):
        nonlocal p; skip()
        if flag: v=float(d[p]); p+=1; return v
        m=NUM.match(d,p); p=m.end(); return float(m.group())
    class T:
        def __len__(s): return 1
    def more():
        skip(); return p<len(d)
    while more():
        if d[p].isalpha(): cmd=d[p]; p+=1
        elif cmd in ('M','m'): cmd='L' if cmd=='M' else 'l'
        C=cmd.upper(); rel=cmd.islower()
        if C=='Z': out.append('Z'); cx,cy=sx,sy; continue
        a=[num(C=='A' and k in (3,4)) for k in range(ARGS[C])]
        if C=='H': x=a[0]+(cx if rel else 0); out.append(f'L{x:g} {cy:g}'); cx=x; continue
        if C=='V': y=a[0]+(cy if rel else 0); out.append(f'L{cx:g} {y:g}'); cy=y; continue
        if C=='A':
            x,y=a[5],a[6]
            if rel: x+=cx; y+=cy
            out.append(f'A{a[0]:g} {a[1]:g} {a[2]:g} {int(a[3])} {int(a[4])} {x:g} {y:g}'); cx,cy=x,y; continue
        pts=[]
        for k in range(0,len(a),2):
            x,y=a[k],a[k+1]
            if rel: x+=cx; y+=cy
            pts+= [x,y]
        out.append(C+' '.join(f'{p:g}' for p in pts)); cx,cy=pts[-2],pts[-1]
        if C=='M': sx,sy=cx,cy
    return ''.join(out)
ic=json.load(open('icons.json'))
json.dump({k:''.join(absolute(e) for e in v) for k,v in ic.items()},open('icons_abs.json','w'))
print(''.join(absolute(e) for e in ic['circle-check']))
