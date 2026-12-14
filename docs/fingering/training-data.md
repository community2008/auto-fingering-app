# 钢琴指法公开语料

这版[乐句模型](../practice-and-fingering.md)用乐谱上已有的指号训练。教学谱常在换手位、穿指或难点处才标指法，同一首作品的不同版本也会给出不同建议。因此分别统计谱本、音符和指号。每个非零指号只计一次，移调、反向增强、蒸馏预测和求解器生成的指号都不增加这个数。

## 重建训练集

在仓库根目录执行以下命令。建议使用 Node.js 24.15 以上的 24.x 或 22.22.2 以上的 22.x，以满足锁定版本的 jsdom 要求。构建数据需要 Python 3.11 以上、curl、[python-ly](../../scripts/fingering/requirements-data.txt) 和项目已有的 Node 依赖。准备重训时建议直接选 Python 3.12–3.14。首次下载约 2.2 GB，建议给原始数据和解压临时文件留 3 GB 空间。运行网页时无需下载训练集。

```sh
npm ci
work="$PWD/.scratch/fingering"
python3 -m venv "$work/venv"
. "$work/venv/bin/activate"
python3 -m pip install -r scripts/fingering/requirements-data.txt
npm run dataset:fingering
```

[构建脚本](../../scripts/fingering/build_dataset.py)默认写入 Git 已忽略的 `.scratch/fingering/`。也可用 `npm run dataset:fingering -- "$work"` 选择其他目录。原始谱本、下载缓存和中间产物保留在本机，请选用独立目录，避开 `public/`、`dist/` 和共享乐谱库。脚本不会训练模型或覆盖网页权重。

| 需求 | 命令 |
| --- | --- |
| 继续上次被中断的下载 | `npm run dataset:fingering -- "$work"` |
| 完全离线地从原始文件重建，使用 4 个 MusicXML 解析进程 | `npm run dataset:fingering -- "$work" --offline --workers 4` |
| 仅检查三个成品的数量和 SHA-256，不访问网络或原始谱 | `npm run dataset:fingering -- "$work" --verify` |
| 按来源、左右手和起音方式评测网页内置模型 | `node scripts/fingering/evaluate.mjs "$work" --set holdout --compare --breakdown` |

### 产物与校验

| 文件 | 用途 | 谱本 | 单手序列 | 起音 | 有效指号 |
| --- | --- | ---: | ---: | ---: | ---: |
| `sequence-train.json` | 已遮去重叠指号，用于拟合 | 386 | 730 | 196,947 | 34,911 |
| `sequence-dev.json` | 选择检查点 | 60 | 114 | 34,031 | 8,697 |
| `sequence-test.json` | 模型定稿后的整谱测试 | 54 | 106 | 30,533 | 7,994 |

每个文件是一个 JSON 数组，每个元素记录一份谱的一只手。`source` 是来源，`name` 以 `-RH` 或 `-LH` 结尾，`hand` 为手别，`cat` 为分组，`sec` 为每 tick 的秒数。`notes[i]` 保存 `[起音 tick, 持续 tick, MIDI 音高]`，`labels[0][i]` 保存对应的 1–5 指。0 表示未标注或因重叠被遮盖，仍保留该音作为上下文。起音按时间和音高排序。

[合并与遮盖](../../scripts/fingering/corpus.py)在临时目录中完成。只有三个文件都与[版本清单](../../scripts/fingering/dataset-v1.json)的数量、来源和 SHA-256 匹配，构建脚本才会替换原来的结果。换机器[重新训练](../practice-and-fingering.md#重新训练乐句模型)时只需复制前两个文件。留出评测可以单独使用 `sequence-test.json`。`complete.json`、`ranote-*.json`、`pdmx-*.json` 保留了遮盖前的指号，不能直接拼接训练。`abc.json`、`mut.json`、`chopin.json` 只供重叠检查和历史对照。

### 下载与版本变动

- [下载清单](../../scripts/fingering/archives.py)固定 Mutopia、Beringer 两个 Git 提交以及 PDMX v9。`mutopia.zip`、`beringer.zip`、`PDMX.csv` 和 `mxl.tar.gz` 放在工作目录根部。大文件先保存为 `.part`，通过长度与 SHA-256 校验后才改名。重试时尽可能断点续传。若服务器不支持续传，例如 GitHub 的 ZIP 下载，脚本会重新下载该文件。
- [RANOTE 提取器](../../scripts/fingering/ranote.py)按清单缓存 `rn/<key>.json` 和 `rn/<key>.svg`，分别对应音符与排版。每份谱都检查提取结果的摘要。离线重建需要四个归档或索引文件和这 270 对缓存文件。
- 如校验失败，先根据报错核对文件名、版本或谱号。可将损坏的文件移出缓存再重试。若上游内容确实变了，需复查版本、授权和对齐结果，再单独建立新版本清单。不要把校验失败当作更新摘要的依据。

### 不下载乐谱运行测试

安装上述依赖后，可用合成谱例检查断点续传、指号对齐、分组、去重、校验失败处理与 MusicXML 导入。

```sh
(
  cd scripts/fingering
  python3 -B -m unittest test_archives test_dataset test_mutopia test_pdmx test_ranote
  node --test read-pdmx.test.mjs
)
```

## 最终清单

| 来源 | 训练 / 验证 / 留出测试，份 | 训练集原始指号 | 去除重叠后训练指号 | 验证指号 | 留出测试指号 |
| --- | ---: | ---: | ---: | ---: | ---: |
| [Mutopia](../../scripts/fingering/sources.tsv) | 44 / 7 / 0 | 6,908 | 6,785 | 734 | — |
| [RANOTE](../../scripts/fingering/ranote.tsv) 车尔尼 | 109 / 15 / 30 | 9,464 | 8,435 | 1,986 | 4,474 |
| RANOTE 拜厄 | 96 / 11 / 0 | 2,824 | 2,600 | 422 | — |
| RANOTE 哈农 | 8 / 1 / 0 | 2,175 | 1,075 | 86 | — |
| [PDMX v9](../../scripts/fingering/pdmx.tsv) | 130 / 26 / 24 | 16,337 | 16,016 | 5,469 | 3,520 |
| **合计** | **387 / 60 / 54** | **37,708** | **34,911** | **8,697** | **7,994** |

份数在遮去重叠片段前统计。遮盖后 12 条单手序列已无指号，其中拜厄 Op.101 第 44 首的左右手都被剔除。最终有 386 份训练谱保留指号，共 730 条单手序列、196,947 个起音。原有的 Beringer 基本功、Mutopia 练习曲，以及四份肖邦谱另作历史对照。它们和表中两组留出测试分别统计。

### 来源、用途与局限

- [Mutopia 固定版本](https://github.com/MutopiaProject/MutopiaProject/tree/af5f362f7544c78691b66f72d1529ffa68c7e6cb/ftp)使用选定的 CC0 乐谱。[读取器](../../scripts/fingering/data.py)的 `--complete` 选项支持指号与音符分行书写，找回了训练集中肖邦 Op.10 No.5 的 597 个标注。原版轻量网络读取的 6,311 个印刷指号和评测文件维持原样。
- [RANOTE 出处](https://ranote.zzxxccvv.com/en/about/sources)逐套列出底本。按[使用条款](https://ranote.zzxxccvv.com/en/terms)只选择明确标为 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) 的乐谱数据。每行清单可用 `https://ranote.zzxxccvv.com/en/s/<key>` 查对应版本，如[车尔尼 Op.299 No.14](https://ranote.zzxxccvv.com/en/s/czerny-op299-014)。从公共演奏事件和排版坐标提取音符、时值及数字。只接受能对齐符头的单个指号，和弦要求同列完整、顺序一致。省去教师伴奏、反复访问和容易混淆左右手的版本。哈农只选 9 首分手清晰且有标注的练习。网页内不包含原谱图像、文字或音色。
- [PDMX v9](https://zenodo.org/records/15571083)提供 254,077 份 MusicXML。采纳[作者关于版权字段冲突的建议](https://github.com/pnlong/PDMX)，同时要求无冲突、有效、许可字段为 `cc-zero` 或 `publicdomain`，且 `tracks=0`。在 175,136 个候选中，463 份同时满足单钢琴声部、双谱表以及有 `<fingering>` 标签，共 50,226 个原始标签。进一步按作品、乐器、标注量和来源筛选，排除现代流行曲改编、归属不明确的谱和重复教学材料，得到 204 份候选。去重后保留 180 份，其中 168 份标为 `cc-zero`，12 份标为 `publicdomain`。这一步使用人工复核的固定 ID 清单。元数据无法保证每个谱本或指号均正确。集合由 Long、Novack、McAuley 与 Berg-Kirkpatrick 以 CC BY 4.0 发布，另见 [PDMX 论文](https://arxiv.org/abs/2409.10831)、[Xu 等人的相关工作](https://arxiv.org/abs/2410.02084)和[署名清单](../../NOTICE)。
- [MusicXML 读取](../../scripts/fingering/read-pdmx.mjs)沿用网页的分手、连音与指号解析，合并同手同键同时起音，略过装饰音和延音线续音。RANOTE 与 PDMX 按每四分音符 0.5 秒归一化。乐谱的声部和谱表只是实际分手的近似，尤其需要留意交叉声部和一手写在两行的片段。

### 如何控制重复与泄漏

先按整份谱划分，再分左右手。Mutopia 沿用原文件划分。RANOTE 将车尔尼 Op.849 全套留作测试，其他练习按原编号能否被 9 整除分到验证集或训练集。PDMX 用谱号的 SHA-256 首字节对 8 取余，0 为测试，1 为验证，其余训练。

[去重脚本](../../scripts/fingering/pdmx.py)用连续 13 个音的音程序列比较整份谱。若两个指纹集合的交集达到较小集合的 30%，优先保留既有语料，其次保留标注更多的 PDMX 版本。对训练谱再检查验证、测试和历史对照的音高走向。凡连续 20 个音相同，或 13–19 音的短参考整段相同，连同移调、镜像和逆序形式一起遮掉相应训练指号，保留未标注的音符上下文。总计遮掉 2,797 个指号。测试指号不参与训练、提前停止和参数选择。这个方法无法排除短动机、类似练习和所有改编版本。作曲家与作品集可以跨组。

### 如何复核来源清单

1. [Mutopia 清单](../../scripts/fingering/sources.tsv)保留人工确认的文件、分组和左右手声部名。一个手别可合并多个声部，名称后可指定移调的半音数。原始 LilyPond 文件只解析文本，不执行其中的脚本。
2. [RANOTE 清单](../../scripts/fingering/ranote.tsv)记录谱号、版本、分组及双手提取结果的 SHA-256。选曲时核对每份谱的来源页和许可，读取页面配置中的版本 `v`，跳过没有可对齐指号的版本。每行摘要由 `ranote.digest(ranote.read(folder, key))` 生成，`folder` 指向 `rn/`。构建时检查每个谱号的分组与摘要。
3. 有 PDMX 缓存时，可用 `python3 scripts/fingering/pdmx.py "$work" --inventory` 重新扫描完整归档，生成 `candidate-scores.json`。里面按标注量列出 463 份谱的编号、标题、作者、许可和筛选结果。74 份少于 10 个原始标签，另有 185 份在检查作品归属、编制和其他来源已收录的教材后未入选。余下的 204 份均在 [PDMX 清单](../../scripts/fingering/pdmx.tsv)内。脚本每次重新计算去重，核对标为 `overlap` 的 24 份是否恰好被排除。人工取舍保存在清单中，重建无需再次选谱。

## 新增数据带来了多少提升

固定 108 维输入、单层双向 LSTM、部分标注 CRF、14 轮训练上限和相同的 8,697 个验证指号。每种来源组合都用 888、1729、666、123 四个随机种子各训练一次，共 16 次。下表为量化模型的平均值，直接选择每个音概率最高的指号，未用蒸馏、指法锁定或手型搜索。

| 训练来源 | 有效指号 | 验证负对数似然，越低越好 | 平均匹配率 | 四次匹配率范围 |
| --- | ---: | ---: | ---: | ---: |
| Mutopia | 6,785 | 0.9744 | 59.47% | 59.38%–59.65% |
| Mutopia + RANOTE | 18,895 | 0.9315 | 62.52% | 62.24%–63.08% |
| Mutopia + PDMX | 22,801 | 0.9072 | 64.30% | 63.91%–64.85% |
| 三个来源 | 34,911 | **0.8863** | **65.65%** | 64.86%–66.34% |

在相同随机种子下，四次的来源排序均与表中相同。三个来源合用比只用 Mutopia 平均高 6.18 个百分点。按验证谱来源拆分，原有 Mutopia 验证谱的平均匹配率从 56.91% 升到 62.77%，RANOTE 从 62.60% 升到 69.58%，PDMX 从 58.38% 升到 64.24%。加入相同手型搜索后，整体验证匹配率从 59.87% 升到 64.57%。

各组每轮遍历相应的训练集，指号总量、曲风与优化步数随来源改变。验证集同时用于选择检查点，标注密集的长曲权重较大。四次运行的范围只描述初始化和训练随机性。最终网页使用蒸馏后的单个模型，另见[整谱评测](../practice-and-fingering.md#整谱评测)。

按[复现步骤](../practice-and-fingering.md#如何复现)准备语料和训练依赖后执行。每个模型的 `Quantized` 行给出负对数似然与匹配率。评测命令的 `Sequence only` 列对应表中匹配率，末尾按验证谱来源列出匹配数。

```sh
compare_fingering_sources() {
  tag="$1"
  shift
  for seed in 888 1729 666 123; do
    out="$work/$tag-$seed"
    OPENBLAS_NUM_THREADS=1 "$py" scripts/fingering/sequence.py "$work" \
      --direct --seed "$seed" --sources "$@" --output "$out.bin" || return 1
    node scripts/fingering/evaluate.mjs "$work" --set dev --compare --breakdown \
      --sequence "$out.bin" --json "$out.json" || return 1
  done
}
compare_fingering_sources original mutopia
compare_fingering_sources exercises mutopia ranote
compare_fingering_sources collection mutopia pdmx
compare_fingering_sources combined mutopia ranote pdmx
```

### 哪类指法最缺标注

下表左侧统计去除重叠后的训练指号，右侧统计 54 份留出谱的原谱指号与两版默认算法的匹配数。每个指号只计入一行。同手同时起音至少两个时归入和弦。只新按一个音时，若同手有前音仍需保持，归入持音中加单音，否则归入单音。计算持音时也考虑未印指号的音符。

| 情形 | Mutopia 训练 | RANOTE 训练 | PDMX 训练 | 留出指号 | 上版匹配 | 新版匹配 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 右手单音 | 3,503 | 6,551 | 6,208 | 4,355 | 2,573 | 2,880 |
| 左手单音 | 894 | 2,743 | 3,442 | 1,425 | 959 | 1,018 |
| 右手和弦 | 1,378 | 1,782 | 2,893 | 705 | 452 | 469 |
| 左手和弦 | 728 | 833 | 2,618 | 795 | 555 | 579 |
| 右手持音中加单音 | 202 | 134 | 601 | 390 | 231 | 255 |
| 左手持音中加单音 | 80 | 67 | 254 | 324 | 211 | 211 |

右手单音多匹配 307 个，占净增 431 个的 71%。按原谱指号分组，4 指的匹配率提升最大，从 591 / 1,250（47.3%）升至 701 / 1,250（56.1%）。左手持音中加单音只有 401 个训练指号，其中 254 个来自 PDMX。这组在留出谱上没有净改善。下一批数据可优先寻找分手与连音清晰、标有左手多声部指法的完整乐谱。仅凭各组的样本量和匹配率无法判定原因。

按[复现步骤](../practice-and-fingering.md#如何复现)准备语料、旧代码和训练依赖后，可直接统计，无需重训。`--breakdown` 始终使用第一套参考指号，方便对照同一批音符。

```sh
for source in mutopia ranote pdmx; do
  "$py" scripts/fingering/sequence.py "$work" --summary --sources "$source"
done
node scripts/fingering/evaluate.mjs "$work" --set holdout --compare --breakdown --baseline "$work/baseline"
```

### 写成普通文字的数字能否用于训练

在同样的 PDMX 授权和钢琴编制条件下，另有 27 份谱没有正式的 `<fingering>`，但在 `<words>` 或 `<text>` 中有至少 10 个独立的 1 到 5 数字。这些数字还可能来自数字低音、计数或练习说明。例如谱号 2770526 的低音谱表有 110 个这样的数字，另有 224 个其他整数。网页不把普通数字当作锁指。

模型定稿后对两份标为 CC0 的巴赫钢琴谱做了[单独检查](../../scripts/fingering/audit_text.py)。只在同一谱表、同一时刻恰有一个数字和一个符头时对齐，跳过倚音和连音续音。2,631 个数字中有 1,734 个能对齐，再从检查侧遮去与已有资料重叠的 7 个。未改动训练集。

| PDMX 谱本 | 可比数字 | 上版匹配 | 新版匹配 |
| --- | ---: | ---: | ---: |
| 3629956，英国组曲第三号 BWV 808 | 1,060 | 599 | 681 |
| 3646826，D 小调托卡塔与赋格 BWV 565 | 667 | 350 | 360 |

合计匹配率从 55.0% 变为 60.3%，严重告警从 345 变为 347。后一份谱有三处单手六音和弦，两个版本各出现三对和弦重指。文本对齐无法确认手别、指号语义和演奏方式，所以只作探索性检查，不计入 54 份留出谱的结果。按[复现步骤](../practice-and-fingering.md#如何复现)准备语料与旧代码后执行以下命令。

```sh
"$py" scripts/fingering/audit_text.py "$work"
node scripts/fingering/evaluate.mjs "$work" --set text --compare --baseline "$work/baseline" --by-piece
```

## 还有哪些更大的数据源

以下资料没有参与本次训练。使用前应确认研究资格、数据访问条件和预期发布方式。

| 资料 | 提供的标注 | 本次取舍 |
| --- | --- | --- |
| [ThumbSet](https://zenodo.org/records/6433702) | 2,523 份部分标指乐谱，[论文表 1](https://eita-nakamura.github.io/articles/Ramoneda_PianoFingeringFromPartiallyAnnotatedScores_2022.pdf#page=3)统计为 178,737 个窗口 | 需申请，限非营利学术研究。窗口有重叠，无法按窗口长度推算独立标注数。与 PDMX 同样来自 MuseScore，需跨库去重。 |
| [PIG](https://beam.kisarazu.ac.jp/research/PianoFingeringDataset/index.html) | 150 首、309 套完整指法 | 限非营利学术用途。多套指法适合比较不同演奏者的选择。 |
| [PianoVid-R](https://huggingface.co/datasets/Timbermorph/PianoVid-R) | 80 位演奏者，39.6 小时、814,554 次 MIDI 起音，约 98% 带从视频提取的指法 | CC BY-NC 4.0，需申请。适合研究实际触键，视频识别有误差。 |
| [PianoVAM v1.2](https://huggingface.co/datasets/PianoVAM/PianoVAM_v1) | 106 份录像带预测指法，其中 11 份有人工标注 | CC BY-NC 4.0。人工与自动标注需分别评估。 |
| [SKY-Piano](https://joonhyungbae.github.io/skypiano/) | 35 首，19 位演奏者。指法由动作捕捉和 MIDI 推断。[论文第 5 节](https://arxiv.org/html/2607.27296v1#S5)报告专业组有 113,023 个 MIDI 音，另对其中 2,269 个音做人工复核 | [申请访问](https://huggingface.co/datasets/SKY-Piano/SKY-Piano)，CC BY-NC-ND 4.0，有额外研究许可。适合研究手型与实际落键。 |
| [APFD](https://arxiv.org/pdf/2303.03745#page=4) | 90 首，155,107 个音，指法概率由视频自动提取 | 未核实逐音文件的公开下载位置和使用条款。作者的 [piano-hands](https://github.com/AmitMY/piano-hands) 提供图像中左右手的定位，不能直接当作逐音指号。 |
| [PiAnnotate 与 FürElise](https://arxiv.org/html/2605.23982v1#S4) | 153 场演奏的初始和人工复核指法 | 作者在数据说明中只开放工具和分析代码，未发布人工修订的指法。 |

如果取得相应许可，优先用 ThumbSet 扩展谱面指法，用 PIG 检验多种合理解。视频数据适合作为另一项任务单独评估。演奏者可能漏音、加音、重复或临时换手，需要先做演奏与谱面的对齐，并按作品和演奏者隔离评测集。
