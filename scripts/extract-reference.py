"""Read-only extraction of user-provided workbooks. Requires openpyxl."""
from pathlib import Path
from datetime import datetime
import hashlib, json, openpyxl
root=Path(__file__).resolve().parents[1]
a=root/'docs/场景一-临时用电模拟数据样例xlsx.xlsx'
b=root/'docs/疑似临代正电量曲线模拟数.xlsx'
def clean(value):
    return value.isoformat(sep=' ') if isinstance(value,datetime) else value
w=openpyxl.load_workbook(a,data_only=True)
records=[]
for n,row in enumerate(w.worksheets[1].values,1):
    if n==1 or row[0] is None: continue
    v=[clean(x) for x in row[:10]]
    records.append(dict(row=n,period=str(v[0]),themes=v[1],voltage=v[2],contractCapacity=v[3],operatingCapacity=v[4],quarterKwh=int(v[5]),electricityType=v[6],energizedAt=v[7],contractEnd=v[8],reason=v[9]))
orders=[dict(row=n,values=[clean(x) for x in row[:11]]) for n,row in enumerate(w.worksheets[2].values,1) if n>1 and any(row)]
c=openpyxl.load_workbook(b,data_only=True).active
points=list(c.values)[4:100]
result=dict(sources=[dict(file=p.name,sha256=hashlib.sha256(p.read_bytes()).hexdigest()) for p in (a,b)],rules=[list(row) for row in list(w.worksheets[0].values)[1:]],anomalies=records,workOrders=orders,curves=[dict(id=key,label=label,capacityKva=315,points=[dict(time=r[0],kwh=r[i]) for r in points]) for i,key,label in [(1,'commercial','商业'),(2,'residential','居民'),(3,'construction','施工')]])
(root/'server/fixtures/reference.json').write_text(json.dumps(result,ensure_ascii=False,indent=2)+'\n')
print('Extracted:',len(records),'anomalies,',len(orders),'orders,',len(points),'points per curve')
