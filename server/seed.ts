/** 演示数据初始化：将来源样例与合成记录写入数据库，并维护数据版本。 */

import type { Database } from 'bun:sqlite';
import reference from './fixtures/reference.json';

export const DATA_VERSION = 'reference-v2';

/** 新导入证据使旧检查点失效，避免恢复后复用过期查询结果。 */
export function checkpointDataset(db: Database) {
  const revision = db
    .query<{ value: string }, []>("SELECT value FROM mock_metadata WHERE key='evidence_revision'")
    .get()?.value;
  return revision ? DATA_VERSION + ':evidence-' + revision : DATA_VERSION;
}

export const DATA_LABEL = '模拟业务数据 v2 · 样例参考与合成场景 · 2026年8–10月';

const cities = ['甲市', '乙市', '丙市', '丁市', '戊市'];

const periods = ['2026-08', '2026-09', '2026-10'];

const endOfMonth = (month: string) =>
  new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0))
    .toISOString()
    .slice(0, 10);

const iso = (value: string) => value.slice(0, 10);

const numberAt = (i: number, m: number) => ((i * 193 + m * 137 + 71) % 997) / 997;

const scenarios = [
  '正常施工',
  '已销户',
  '非临时用电',
  '续签后消除逾期',
  '居民转供待整改',
  '夜间连续施工',
  '停工低电量',
  '到期未办手续',
] as const;

export function seed(db: Database) {
  if (
    db
      .query<{ value: string }, [string]>('SELECT value FROM mock_metadata WHERE key=?')
      .get('version')?.value === DATA_VERSION
  ) {
    return;
  }
  db.transaction(() => {
    // 只替换模拟业务表，保留会话历史和执行日志。
    for (const table of [
      'inspection_events',
      'load_readings',
      'customer_profiles',
      'anomalies',
      'work_orders',
      'energy',
      'customers',
      'rule_versions',
      'reference_orders',
      'curve_templates',
    ]) {
      db.exec(`DELETE FROM ${table}`);
    }
    const rules = [
      ['合同逾期', '装表/无表临时用电且未销户；合同到期日期早于月末筛查日期。日期相等不算逾期。'],
      [
        '疑似临代正',
        '样例条件：合同未到期、送电超过3年、运行容量≥315kVA、近三月电量>容量×450小时。夜间分支的“日平均电量”与“50kw”口径待确认，不自动判定；样例既有标签保留并提示冲突。',
      ],
    ];

    for (const [theme, description] of rules) {
      db.run('INSERT INTO rule_versions VALUES(?,?,?,?)', [
        theme,
        'sample-v2',
        '2026-01-01',
        description,
      ]);
    }
    for (const item of reference.workOrders) {
      db.run('INSERT INTO reference_orders VALUES(?,?)', [
        `REF-WO-${item.row}`,
        JSON.stringify({
          ...item,
          source: reference.sources[0].file,
          sheet: '历史工单',
          customerLink: null,
          note: '原表缺少工单和客户编号，仅为独立参考案例，不自动关联客户；原文中的日期/状态冲突未改写。',
        }),
      ]);
    }
    for (const curve of reference.curves) {
      const total = curve.points.reduce((sum, p) => sum + p.kwh, 0);

      const night = curve.points.slice(8, 20).reduce((sum, p) => sum + p.kwh, 0);

      db.run('INSERT INTO curve_templates VALUES(?,?)', [
        curve.id,
        JSON.stringify({
          ...curve,
          source: reference.sources[1].file,
          sheet: '96点电量与曲线',
          unit: 'kWh/15分钟',
          dayKwh: Number(total.toFixed(3)),
          night02to05Kwh: Number(night.toFixed(3)),
          nightShare: Number((night / total).toFixed(4)),
          nightAverageKw: Number((night / 3).toFixed(3)),
          note: '单日典型模板，无日期及客户编号；不能证明某客户连续多日命中夜间规则。',
        }),
      ]);
    }

    for (let i = 0; i < 200; i++) {
      const id = `C${2001 + i}`,
        city = i % 5,
        local = Math.floor(i / 5),
        src = reference.anomalies[i];

      const scenario = src ? '来源异常快照' : scenarios[(i - 97) % scenarios.length];

      const capacity = src?.operatingCapacity ?? [80, 160, 250, 315, 400, 630, 800, 1250][i % 8];

      const voltage = src?.voltage ?? (capacity < 315 ? '交流380V' : '交流10kV');

      const start = src
        ? iso(src.energizedAt)
        : scenario === '居民转供待整改'
          ? '2021-06-18'
          : '2024-03-12';

      const contractEnd = src
        ? iso(src.contractEnd)
        : scenario === '到期未办手续'
          ? '2026-09-15'
          : scenario === '停工低电量'
            ? '2026-07-31'
            : scenario === '续签后消除逾期'
              ? '2026-08-15'
              : '2027-06-30';

      const electricityType =
        src?.electricityType ??
        (scenario === '非临时用电' ? '非临时用电' : i % 9 === 0 ? '无表临时用电' : '装表临时用电');

      const purpose = src
        ? '项目施工临时用电（合成用途，待核实）'
        : scenario === '居民转供待整改'
          ? '住宅项目临时供电，合成现场记录显示已入住'
          : scenario === '夜间连续施工'
            ? '隧道工程连续施工'
            : scenario === '非临时用电'
              ? '正式商业用电'
              : '建设项目临时用电';

      const name = `${cities[city][0]}${['城建', '路桥', '园区', '安置房', '水利'][local % 5]}${String(local + 1).padStart(2, '0')}号项目（模拟）`;

      db.run('INSERT INTO customers VALUES(?,?,?,?,?,?,?,?)', [
        id,
        name,
        cities[city],
        `${cities[city][0]}${['东', '西', '南', '北'][local % 4]}县`,
        capacity,
        start,
        contractEnd,
        purpose,
      ]);

      const flags: string[] = [];

      const sourceThemes = src
        ? src.themes.split('、').map((t) => (t === '临电逾期' ? '合同逾期' : t))
        : [];

      if (src) {
        if (sourceThemes.includes('合同逾期') && contractEnd >= '2026-10-31') {
          flags.push('来源逾期标签与月末筛查日期不符，需核对实际筛查时间/合同快照');
        }
        if (sourceThemes.includes('疑似临代正') && contractEnd < '2026-10-31') {
          flags.push('来源疑似临代正标签与规则的合同未到期前提不符');
        }
        if (
          src.reason.includes('超3年') &&
          (!(start < '2023-10-31') || capacity < 315 || src.quarterKwh <= capacity * 450)
        ) {
          flags.push('来源长周期高电量描述与日期/容量/三月电量条件不完全一致');
        }
        if (src.reason.includes('凌晨')) {
          flags.push('来源夜间规则单位与天数口径待确认，且未提供客户逐日96点数据');
        }
        if (src.themes === '临电逾期' && src.reason.includes('超3年')) {
          flags.push('来源命中主题与异常类型描述不完全一致');
        }
      }

      const quarter =
        src?.quarterKwh ??
        (scenario === '停工低电量'
          ? 0
          : scenario === '居民转供待整改'
            ? capacity * 620
            : Math.round(capacity * (90 + numberAt(i, 1) * 220)));

      // 精确拆分来源的 8–10 月电量合计；更早月份使用合成的季节性历史。
      const aug =
        start.slice(0, 7) > '2026-08' ? 0 : Math.round(quarter * (0.25 + numberAt(i, 2) * 0.1));

      const sep =
        start.slice(0, 7) > '2026-09'
          ? 0
          : Math.round(quarter * (aug === 0 ? 0.2 : 0.27 + numberAt(i, 3) * 0.08));

      for (let m = 0; m < 24; m++) {
        const month = new Date(Date.UTC(2024, 10 + m, 1)).toISOString().slice(0, 7);

        let kwh =
          m === 21
            ? aug
            : m === 22
              ? sep
              : m === 23
                ? quarter - aug - sep
                : Math.round(
                    (quarter / 3) *
                      (0.65 + numberAt(i, m) * 0.6) *
                      (1 + 0.12 * Math.cos((m * Math.PI) / 6)),
                  );

        if (!src && scenario === '已销户' && month >= '2026-08') {
          kwh = 0;
        }
        if (month < start.slice(0, 7)) {
          kwh = 0;
        }
        db.run('INSERT INTO energy VALUES(?,?,?)', [id, month, kwh]);
      }

      const profile = {
        datasetVersion: DATA_VERSION,
        scenario,
        voltage,
        contractCapacity: src?.contractCapacity ?? capacity,
        operatingCapacity: capacity,
        electricityType,
        energizedAt: start,
        accountStatus: scenario === '已销户' ? '已销户' : '正常',
        closedAt: scenario === '已销户' ? '2026-07-20' : null,
        renewal:
          scenario === '续签后消除逾期'
            ? { effectiveAt: '2026-09-05', contractEnd: '2027-08-15' }
            : null,
        source: src
          ? {
              file: reference.sources[0].file,
              sheet: '异常明细数据示例',
              row: src.row,
              original: src,
            }
          : null,
        qualityFlags: flags,
        provenance: src
          ? '来源容量/日期/三月电量/10月标签；客户ID、名称、地区、用途、月电量拆分与历史为合成'
          : '完整合成对照场景',
        curveTemplateId:
          scenario === '居民转供待整改'
            ? 'residential'
            : scenario === '夜间连续施工'
              ? 'construction'
              : null,
      };

      db.run('INSERT INTO customer_profiles VALUES(?,?)', [id, JSON.stringify(profile)]);

      for (let m = 0; m < periods.length; m++) {
        const month = periods[m],
          at = endOfMonth(month);

        let themes: string[] = [];

        if (src) {
          // 10 月保留来源快照；更早月份明确标为合成，不冒充来源中的历史记录。
          themes =
            m === 2
              ? sourceThemes
              : sourceThemes.filter((theme) =>
                  theme === '合同逾期'
                    ? contractEnd < at && i % (m === 0 ? 4 : 5) !== 0
                    : start < `${Number(month.slice(0, 4)) - 3}${at.slice(4)}` &&
                      i % (m === 0 ? 3 : 4) !== 0,
                );
        } else if (electricityType !== '非临时用电' && scenario !== '已销户') {
          const effectiveEnd = scenario === '续签后消除逾期' && m >= 1 ? '2027-08-15' : contractEnd;

          if (effectiveEnd < at) {
            themes.push('合同逾期');
          }
          if (scenario === '居民转供待整改') {
            themes.push('疑似临代正');
          }
        }

        for (const theme of themes) {
          const key = `${id}-${month}-${theme}`;

          db.run('INSERT INTO anomalies VALUES(?,?,?,?,?,?)', [
            key,
            id,
            month,
            theme,
            key,
            'sample-v2',
          ]);

          if (i % 19 === 0) {
            db.run('INSERT INTO anomalies VALUES(?,?,?,?,?,?)', [
              key + '-replay',
              id,
              month,
              theme,
              key,
              'sample-v2',
            ]);
          }
        }
      }

      // 来源工单缺少关联键，不将它们强行关联到 97 条来源异常。
      if (!src) {
        const cases: Record<
          string,
          { theme: string; status: string; date: string; conclusion: string; evidence: string }
        > = {
          续签后消除逾期: {
            theme: '合同逾期',
            status: '已整改',
            date: '2026-09-05',
            conclusion: '合成案例：已完成延期续签，9月起不再命中逾期。',
            evidence: '合成续签回单；原合同至2026-08-15，新合同至2027-08-15。',
          },
          居民转供待整改: {
            theme: '疑似临代正',
            status: '整改中',
            date: '2026-08-20',
            conclusion: '合成案例：现场核实居民已入住、临时电源带正式负荷，等待正式电改造。',
            evidence: '合成现场核查记录与整改通知；并非来源表客户的实际证据。',
          },
          夜间连续施工: {
            theme: '疑似临代正',
            status: '未查实',
            date: '2026-09-12',
            conclusion: '合成案例：夜间用电源于隧道连续施工，现场未发现商业或居民转供。',
            evidence: '合成施工计划与现场核查；典型曲线仅用于解释，未据此判定夜间规则命中。',
          },
          停工低电量: {
            theme: '合同逾期',
            status: '核查中',
            date: '2026-09-18',
            conclusion: '合成案例：长期停工且电量为零，合同仍逾期，待核对撤场及销户手续。',
            evidence: '合成在途核查任务，尚无销户完成回单。',
          },
          到期未办手续: {
            theme: '合同逾期',
            status: '待核查',
            date: '2026-10-08',
            conclusion: '合成案例：9月合同到期，尚无续签或正式用电办理记录。',
            evidence: '合成待核查线索，未出具现场结论。',
          },
        };

        const c = cases[scenario];

        if (c) {
          db.run(
            'INSERT INTO work_orders (id,customerId,theme,status,conclusion,evidence,updatedAt) VALUES(?,?,?,?,?,?,?)',
            [`WO2-${id}`, id, c.theme, c.status, c.conclusion, c.evidence, c.date],
          );
        }
      }
    }

    db.run('INSERT OR REPLACE INTO mock_metadata VALUES(?,?)', ['version', DATA_VERSION]);
    db.run('INSERT OR REPLACE INTO mock_metadata VALUES(?,?)', [
      'sources',
      JSON.stringify(reference.sources),
    ]);
  })();
}
