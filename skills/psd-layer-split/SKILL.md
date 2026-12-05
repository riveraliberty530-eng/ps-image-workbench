---
name: psd-layer-split
description: 把一张扁平的海报、电商主图或设计稿拆成可编辑的分层 PSD：文字变成可编辑文字层（自动匹配字体、字号、字距和位置），每个物件是完整、可移动的独立图层（被挡住的部分由生图模型补全），背景是去掉前景后的干净底图，各层位置与原图逐像素对齐。用户说“拆分图层”“拆层”“图片转 PSD”“还原成分层 PSD”“把这张图做成可编辑 PSD”“海报转 PSD”时使用。需要能做图生图/编辑的生图工具（如 555-image 技能或 Codex 内置生图）。
---

# 图片拆分为可编辑 PSD

你负责看图写拆分方案（plan.json）和调用生图模型。脚本负责对齐、抠图、修补、字体匹配和写 PSD。

脚本的原则：**生成图只用在原图里看不到的地方**（物件被挡住的部分、物件移走后露出的背景）。原图看得到的像素、边缘和颜色都直接取自原图，所以生图模型画歪几像素、颜色偏一点、尺寸不对都没关系，脚本会先配准再使用。

## 环境

- 脚本：`<skill_root>/scripts/psdsplit.mjs`，依赖已经装在 `scripts/node_modules`。需要 Node.js 20 以上（`node --version`）。
- 若 `node_modules` 缺失：在 `scripts` 目录运行 `npm install`。
- 生图：优先用 `555-image` 技能的 `edit` 命令（OpenAI 兼容的 images/edits 接口，和 Photoshop 插件调用方式一致，测试结论可直接迁移）。先读该技能的 SKILL.md 了解本机的 Python 路径和命令格式。没有这个技能时用 Codex 内置生图，必须把 `source.png` 作为输入图。
- 不要打印或记录 API Key。

下面用 `$S` 表示 `node <skill_root>/scripts/psdsplit.mjs`，`$W` 表示工作目录（例如 `<项目>/psd-split/<图片名>`）。

## 流程

### 1. 准备

```bash
$S prepare <原图路径> $W
```

生成 `$W/source.png`（统一成不透明 PNG）、`grid.png`（带 0.1 间隔坐标网格）、`plan.json` 模板和 `gen/` 目录。

### 2. 写拆分方案 plan.json

用 view_image 看 `source.png` 和 `grid.png`，必要时裁局部放大看。按 [plan 格式](references/plan-format.md) 改写 `$W/plan.json`。要点：

- `elements` **从后到前**排列（最底下的物件在前，文字通常在最后）。
- 框坐标都是相对整幅图的 0–1 小数，格式为 `[x, y, w, h]`。物件可用 `objectBox` 紧贴**可见实体**，另用 `shadowBox` 圈定地面投影允许出现的区域。只写 `box` 时沿用旧用法，框住可见实体和投影。文字始终用 `box`。
- 文字**一行一个元素**，`text` 逐字照抄（含标点、大小写、空格），写 `color`、`fontFamily`（猜测的字体，例如 `Microsoft YaHei`、`思源黑体`、`Arial`）、`fontStyle`（regular / bold / italic）。描边字、渐变字、手写字、变形艺术字照样列出，但写 `"editable": false`。
- 物件按“设计师会单独拖动的整体”划分：一件商品、一个人物、一个价格标签底板、一个徽章。物件上印的字/图案如果要单独编辑，单列一个元素并写 `"parent": "<物件 id>"`，生图时会把它从物件表面去掉。
- 不要列背景本身（底色、渐变、场景）。最多 24 个元素。
- 纯色几何块、细线等简单形状可以写 `"kind": "shape", "generate": false`，只取可见像素，不调用生图。

### 3. 检查方案

```bash
$S check-plan $W
```

在 `$W/plan-preview.png` 里核对实体框与紫色细线影框。编号按从后到前排列。修改影框后，物件提示词和该物件的生成素材可继续使用。通过后脚本会写出：

- `gen/PROMPTS.md`：每张要生成的图、保存路径和提示词。
- `gen/prompts/<id>.txt`：单独的提示词文件。
- 命令输出里的 `jobs`：每项的 `out`（保存路径）、`promptFile`，以及 `stale`（图片已存在但提示词变了，必须重新生成）。

### 4. 逐张生成

对 `jobs` 里每一项调用生图工具：**输入图都是 `$W/source.png`**，提示词用对应的 `promptFile`，输出 PNG 保存到 `out`。例如用 555-image：

```bash
<python> <555-image>/scripts/gpt_image_2.py edit --image $W/source.png --prompt-file $W/gen/prompts/<id>.txt --out $W/gen/<id>.png
```

每张生成后快速检查一次（可以生成缩略图再看，避免大图占用上下文）：

| 图 | 合格标准 | 不合格就重生成 |
| --- | --- | --- |
| `gen/background.png` | 构图和原图相同；所有列出的物件和文字都没了；补出的背景自然 | 物件残留、构图改变、出现新东西 |
| `gen/<物件>.png` | 只剩这个物件本体（不带落地投影），在原来的位置和大小；背景是提示词指定的纯色键控色；被挡部分补完整 | 物件被居中或缩放、变形走样、背景不是纯色、物件里出现键控色、带着大片投影 |

每张最多重试 2 次。重试时可以在提示词末尾补一句针对性的要求（例如“物件必须保持在画面右下方原来的位置”）。

### 5. 合成图层

```bash
$S build $W
```

输出 `layers/*.png`、`preview.png`、`diff.png`、`qa.json` 和 `manifest.json`。图层按全画布对齐，`*-shadow.png` 用正片叠底。旧 `debug/moved.png` 仍把各物件连同投影交替横移画布宽度的 12%。

在 `qa.json` 的 `movement` 中查看逐物件的四向试移。每个方向移动对应画布尺寸的 12%，其余图层原位。记录物件和投影的裁失、原占位露出面积，以及每段触边投影的平均和最小透射率。每个触边方向各输出一组对照。没有触边的物件输出损失最小且露底最多的一组。按 `views[].files` 打开带影、关影、隐藏整组三张 PNG，分别检查投影同步、物件边缘和底图。

看 `warnings`、`recomposite.psnr`、`recomposite.pixelsOver20Count` 与 `diff.png`。在 plan 中写了像素矩形 `qaRegions` 时，`qa.json.local` 会列出各区的 PSNR 和 RGB RMS 大于 20 的像素数。按下表处理：

| 提示 | 处理 |
| --- | --- |
| 背景生成图和原图对不齐 / 在「X」位置和原图几乎一样 | 重生成 `gen/background.png` |
| 「X」生成图与原图对不齐 / 背景不是纯色 / 没有找到物件 | 重生成 `gen/X.png`；物件里含键控色时在 plan 里给它指定别的 `keyColor`（如 `#FF00FF`）后重新 check-plan |
| 文字「…」没有提取到笔画 | 检查该文字的 box 是否框准、color 是否大致正确 |
| 文字「…」字体匹配度低 | 改 `fontFamily` 试别的字体；仍然低就写 `"editable": false` 保留像素层 |
| 「X」的生成图比原图里的物件小 | 轮廓已按原图补齐；如果被遮挡的部分也明显缺一块，重生成 `gen/X.png` |
| 「X」的投影延伸到画布边缘 | 原图外的投影无法恢复，告知用户即可 |
| 隐藏整组后原位置有残影 | 重生成背景，或检查投影是否完全落在 `shadowBox` 或旧 `box` 内 |
| PSNR 偏低 | 在 diff.png 里找亮区，通常是漏列的元素（加进 plan）或框错 |

改完 plan 后要重新运行 check-plan；只重生成图片时直接重新 build。

### 6. 写 PSD

```bash
$S psd $W            # 输出 $W/result.psd，并自动读回校验
```

读回报告里核对图层数、文字层字体和字号、投影层的 `blend: multiply` 与 `recompositePsnr`（应 ≥ 32 dB）。移位读回的每张对照图应为 `differentPixels: 0`。PSD 包含背景、物件组、文字组和隐藏的原图参考层。有投影的物件各在一个子组，拖动子组即可整体移动。文字层同时保存显示像素和可编辑文字信息，双击编辑后按匹配到的字体重新排版。若用户只要像素文字，用 `$S psd $W out.psd --raster-text`。

### 7. 交付

告诉用户 PSD 路径，并简要说明：

- 图层结构（背景 / 物件组（含投影子组）/ 文字组 / 隐藏的原图参考层）。
- 每个文字层匹配到的字体和字号；匹配度低或保留为像素的文字。
- 哪些物件的被遮挡部分、哪块背景是生图模型补出来的（这些地方是推测内容）。
- 仍然存在的警告。

不要附带中间文件，除非用户要。

## 自检

改动脚本后运行合成数据自测（不调用生图，约 20 秒）：

```bash
$S selftest
```

全部 ✓ 才算通过。它会检查物件轮廓、边缘 alpha、文字、底图修补、PSD 读回和移位对照，也覆盖实体框与影框拆分、短影、分离投影和强弱影透射率。

## 参考

- [plan.json 格式](references/plan-format.md)
- [方法说明与插件移植](references/method-and-porting.md)
