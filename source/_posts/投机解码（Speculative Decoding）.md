---
title: 投机解码（Speculative Decoding）
date: 2026-11-30
updated: 2026-12-09
home_cover: 自回归解码与投机解码.png
home_cover_height: 200
mathjax: true
---

### 什么是投机解码

#### 自回归解码
&emsp;&emsp;大部分大模型的自回归解码机制使得“一次只算一个 token”，每一步都要把全部模型参数从显存搬到计算单元，GPU 的算力大量闲置。投机解码（Speculative Decoding）用一个更便宜的草稿来源先猜出若干 token，再让目标大模型一次性并行验证：猜对了就一次前进多步，猜错了就回退到第一个不一致的位置。
&emsp;&emsp;给定输入序列 $x_1,\dots,x_t$，自回归语言模型 $M_q$ 按下面的方式生成下一个 token：

$$
x_{t+1}\sim q_{t+1}=M_q\left(x\mid x_{\le t}\right).
$$

&emsp;&emsp;要生成完整回答，就只能把上一步的输出拼回输入，再重复一次前向。问题在于，大模型单步前向的主要瓶颈通常不是矩阵乘法的计算量，而是**显存带宽**：为了算出一个 token，需要把数十亿甚至上百亿参数从高带宽显存（HBM）搬到 GPU 的片上缓存。一次搬运只换来一个 token，计算单元大部分时间都在等数据，这就是典型的 memory-bound。
#### 投机解码

&emsp;&emsp;投机解码的想法很朴素：既然很多 token 其实很好猜，那就先让一个便宜（成本低、参数少、速度快）的方式连续猜出 $K$ 个草稿 token，再让目标模型一次性验证这些候选。

<img src="投机解码（Speculative Decoding）/自回归解码与投机解码.png" alt="自回归解码与投机解码对比" style="width:80%; max-width:600px;">
<div style="text-align:center; color:#888; font-size:0.9em; margin-top:0.4em;">图 1：自回归解码（左）与投机解码（右）。</div>

&emsp;&emsp;一次完整的投机解码迭代包含三个阶段：

1. **草稿（Drafting）**：草稿来源以较低成本生成 $K$ 个候选 token $\tilde{x}_1,\dots,\tilde{x}_K$；
2. **验证（Verification）**：目标模型把原前缀和草稿拼在一起，一次前向并行计算 $K+1$ 个位置的分布；
3. **接受与修正（Accept & Correct）**：从第一个草稿 token 开始逐个检查，接受通过验证的前缀；遇到第一个不通过的 token，就用目标模型的分布修正它，并丢弃它后面的所有草稿。

&emsp;&emsp;形式化地，草稿阶段可以写成：

$$
p_1,\dots,p_K=\operatorname{DRAFT}\left(x_{\le t},M_p\right),\qquad
\tilde{x}_i\sim p_i,\quad i=1,\dots,K.
$$

&emsp;&emsp;验证阶段，目标模型并行计算 $K+1$ 个条件分布：

$$
q_i=M_q\left(x\mid x_{\le t},\tilde{x}_{\lt i}\right),\qquad i=1,\dots,K+1.
$$

&emsp;&emsp;如果 $K$ 个草稿全部通过，目标模型还会从第 $K+1$ 个分布中额外采样一个 token。因此一次迭代至少产出 1 个 token，最多产出 $K+1$ 个 token。即使草稿全错，也只会退回正常的一步目标模型解码；代价是草稿和额外验证带来的计算开销。

&emsp;&emsp;实际加速比主要取决于三个量：接受率 $\alpha$、草稿长度 $K$、草稿成本 $c$。在最理想化的独立同分布假设下，一次迭代期望接受的 token 数为：

$$
\mathbb{E}[A]=\sum_{i=1}^{K}\alpha^i
=\frac{\alpha\left(1-\alpha^K\right)}{1-\alpha},
$$

&emsp;&emsp;加速比可以粗略写成：

$$
\text{Speedup}\approx
\frac{1+\mathbb{E}[A]}{1+cK}.
$$

&emsp;&emsp;这个式子解释了几个投机解码的优化方向：草稿越准，$\alpha$ 越高，收益越大；草稿长度$K$ 不是越大越好，越靠后的草稿越容易被拒绝；草稿模型不能太慢。

&emsp;&emsp;草稿不一定非要是一个小模型：它可以来自独立的小模型、目标模型自身的特征或预测头，也可以来自检索、n-gram、缓存等来源。验证也不只有一种方式：贪心验证、拒绝采样、块验证、树形验证，适用的温度和输出保证都不一样。

<img src="投机解码（Speculative Decoding）/投机解码.png" alt="投机解码" style="width:80%; max-width:620px;">
<div style="text-align:center; color:#888; font-size:0.9em; margin-top:0.4em;">图 2：投机解码分类总览。★ 表示当前主流/生产常用；[G]/[D]/[B]/[R]/[?] 表示验证保真度标签。</div>

### 草稿 Drafting

&emsp;&emsp;草稿方法大致可以分成三类：

- **参数化、独立模型**：用一个独立的小模型做草稿，不读目标模型的内部状态；
- **参数化、借助目标模型**：复用目标模型的层、hidden state、特征或预测头；
- **非参数化**：从历史 token、prompt、datastore、缓存里检索或匹配候选。

&emsp;&emsp;下面四种主流方法分别代表不同的路线：EAGLE 和 Medusa 借助目标模型，MTP 把多 token 预测写进模型训练，N-Gram 则完全不用草稿模型。

#### EAGLE

&emsp;&emsp;EAGLE 的出发点是：目标模型的最后一层 hidden state 已经包含了丰富的上下文信息，草稿模型不必从 token 开始重新理解整句话，只需要学会“在已有特征 $f_t$ 的基础上，如果又看到了一个新 token，目标模型下一步的特征 $f_{t+1}$ 会长什么样”。

<img src="投机解码（Speculative Decoding）/EAGLE原理图.png" alt="EAGLE 原理图" style="width:70%; max-width:520px;">
<div style="text-align:center; color:#888; font-size:0.9em; margin-top:0.4em;">图 3：EAGLE 的草稿流程。</div>

&emsp;&emsp;具体流程如下：

1. 目标模型正常前向，得到当前 hidden state $f_t$，并采样出下一个 token $x_{t+1}$；
2. 把 $f_t$ 和 $x_{t+1}$ 的 embedding 拼接，送入 EAGLE 的 Auto-regression Head；
3. Head 预测下一步特征 $\hat{f}_{t+1}$；
4. 用目标模型的 LM Head 把 $\hat{f}_{t+1}$ 映射到词表，采样出草稿 token $x_{t+2}$；
5. 把 $\hat{f}_{t+1}$ 和 $x_{t+2}$ 的 embedding 再拼起来，重复 2–4，得到一串草稿 token；
6. 目标模型一次前向验证整串草稿，接受前缀，修正第一个不一致的位置。

&emsp;&emsp;训练时，EAGLE 同时优化两个目标：一个回归损失，让预测特征逼近目标模型的真实特征；一个分类损失，让由预测特征得到的 token 分布逼近真实 token。这样草稿模型既学到了“特征长什么样”，也学到了“最终要预测哪个 token”。

&emsp;&emsp;**draft head 需要单独训练** 。目标模型在训练时是冻结的，只训练 EAGLE 的 draft head；训练数据来自目标模型在训练语料上的 hidden state 和 token。训练完成后，推理引擎加载的是“目标模型 + 预训练好的 EAGLE checkpoint”。而且 EAGLE checkpoint 和 target model 强绑定：hidden size、tokenizer、embedding、LM Head、EAGLE-3 读取的层索引都要匹配。换一个 target model，通常就要换对应的 EAGLE checkpoint；如果目标模型做过较大微调，原 checkpoint 的接受率也可能下降，需要重新训练或对齐。

&emsp;&emsp;EAGLE 还用树形结构一次生成多个候选分支，并用 tree attention 让目标模型一次验证整棵树。EAGLE-2的优化是不再固定 top-k，而是先扩展、再按累计概率 rerank，把低概率分支剪掉，减少无效的草稿和验证。

<img src="投机解码（Speculative Decoding）/EAGLE-2原理图.png" alt="EAGLE-2 动态草稿树" style="width:70%; max-width:440px;">
<div style="text-align:center; color:#888; font-size:0.9em; margin-top:0.4em;">图 4：EAGLE-2 的动态草稿树：先按 top-k 扩展，再按累计概率 rerank 剪枝。</div>

&emsp;&emsp;EAGLE-3 则从结构上改：不再只取目标模型最后一层的特征，而是融合前、中、后多层特征，用 FC 统一维度后再和 token embedding 拼接，输入 draft head。图 5 中的 ①②③ 标出了多层特征读取和特征外推的循环。

<img src="投机解码（Speculative Decoding）/EAGLE-3原理图.png" alt="EAGLE-3 多层特征结构" style="width:60%; max-width:400px;">
<div style="text-align:center; color:#888; font-size:0.9em; margin-top:0.4em;">图 5：EAGLE-3 融合目标模型多层特征的结构。</div>

&emsp;&emsp;EAGLE 系列目前是生产环境里最常见的高性能草稿方案之一。

#### Medusa

&emsp;&emsp;Medusa 的思路更直接：既然目标模型最后一层已经算出了 $f_t$，那就在 $f_t$ 上并联多个轻量预测头，让每个头分别预测未来第 2、第 3、第 4 个 token。

<img src="投机解码（Speculative Decoding）/Medusa原理图.png" alt="Medusa 原理图" style="width:70%; max-width:520px;">
<div style="text-align:center; color:#888; font-size:0.9em; margin-top:0.4em;">图 6：Medusa 的多解码头结构。</div>

&emsp;&emsp;对第 $k$ 个 Medusa Head，它通常是一个带残差的轻量块：

$$
h_k=f_t+\operatorname{SiLU}\left(W_k f_t\right),
$$

&emsp;&emsp;然后复用目标模型原来的 LM Head 权重，把 $h_k$ 映射到词表：

$$
P\left(x_{t+k+1}\right)=\operatorname{Softmax}\left(W_{\mathrm{lm}}h_k\right).
$$

&emsp;&emsp;这样每个头只增加一个很小的矩阵，不需要单独训练一个完整的 draft model。推理时，每个头给出 top-k 候选，Medusa 把这些候选组合成树，用 tree attention 一次验证多条路径。

&emsp;&emsp;Medusa 提供两种训练方式：MEDUSA-1 冻结目标模型，只训练解码头，显存开销小；MEDUSA-2 联合微调目标模型和解码头，效果更好，但训练成本更高。验证阶段既可以用标准拒绝采样，也可以用 Medusa 提出的 typical acceptance：用一个温度阈值挑选“看起来合理”的候选，接受率更高，但不保证严格分布一致。

#### MTP

&emsp;&emsp;MTP（Multi-Token Prediction）不是“在推理时外挂一个 draft model”，而是**在训练阶段就让模型学会一次预测多个未来 token**。它的结构是在共享的 Transformer trunk 上接 $n$ 个独立的输出头，每个头负责预测未来第 1、第 2、……、第 $n$ 个 token。

<img src="投机解码（Speculative Decoding）/MTP原理图.png" alt="MTP 原理图" style="width:70%; max-width:520px;">
<div style="text-align:center; color:#888; font-size:0.9em; margin-top:0.4em;">图 7：MTP 的多 token 预测结构。</div>

&emsp;&emsp;训练时，每个位置都要求模型预测后面多个 token，因此 MTP 可以看作一种辅助训练目标：它迫使模型在内部表征里保留更多“未来信息”，对代码、推理等任务也有帮助。推理时有两种用法：

- 只用第一个头做普通的 next-token 预测，额外的头丢弃；
- 用额外的头产生候选 token，再交给目标模型验证，从而加速推理。

&emsp;&emsp;DeepSeek-V3、Qwen3.5/3.8 等模型原生带有 MTP 模块，vLLM、SGLang、TensorRT-LLM 都有专门的 MTP 推理路径。和 EAGLE 相比，MTP 更“原生”：它需要模型厂商在预训练/后训练阶段就把多 token 预测写进模型；EAGLE 则更像一个后训练的 draft head，适合在已有模型上追加。

#### N-Gram

&emsp;&emsp;N-Gram 草稿没有 draft model，它的假设是“历史会重演”：如果当前生成的最后 $n$ 个 token 在之前出现过，那么后面跟着的内容很可能和之前一样。于是它直接在 prompt、历史输出或 datastore 里查找相同的 n-gram，把匹配片段后面的 $m$ 个 token 拿来做草稿。

<img src="投机解码（Speculative Decoding）/N-gram原理图.png" alt="N-Gram 草稿流程" style="width:90%; max-width:720px;">
<div style="text-align:center; color:#888; font-size:0.9em; margin-top:0.4em;">图 8：N-Gram / Prompt Lookup 的匹配与草稿流程。</div>

&emsp;&emsp;以 Prompt Lookup Decoding（PLD）为例：

1. 取当前前缀的最后 $n$ 个 token 作为 query；
2. 在 prompt 或历史文本里找相同的 n-gram；
3. 把匹配位置后面的 $m$ 个 token 作为草稿；
4. 交给目标模型并行验证。

&emsp;&emsp;这类方法完全不需要训练，额外开销主要是一次字符串/哈希查找，特别适合代码改写、RAG、摘要、重复性强的文本。N-Grammys 进一步把 N-gram 来源扩展到模型权重和上下文，并研究不同 n-gram 策略的组合；REST 则用 datastore 检索后缀匹配，构造候选树。

&emsp;&emsp;它的局限也很明显：如果任务本身重复性低，或者当前片段在历史里找不到匹配，N-Gram 就提不出有效草稿。这时接受率会很低，加速效果不如 EAGLE、Medusa 这类参数化草稿。

#### 草稿的优化方向

&emsp;&emsp;研究对草稿的优化大体集中在几个方向：

- **提高接受率，让草稿更像目标模型**：用目标特征、蒸馏/在线 KD、对齐训练目标；EAGLE 的特征外推、Medusa 的多头、MTP 的原生多 token 训练，本质上都在让草稿分布更接近 target。
- **降低草稿成本**：更小/更轻的 draft；跳层/早退；并行/块式草稿；n-gram/retrieval；复用目标模型 embedding/LM head；复用或精简 KV/状态。
- **动态草稿长度与停止策略**：根据置信度、历史接受率或任务难度决定猜多少、什么时候停；EAGLE-2 的动态树、SpecDec++ 的停止预测、adaptive draft length 都属于这一类。
- **候选组织与多样性**：树形草稿、多草稿、候选 rerank/剪枝；EAGLE-2/3、Medusa、SpecTr 分别从树结构、多分支、多候选角度提升有效接受长度。
- **系统与部署优化**：batch、KV cache、kernel、量化、调度，以及为不同 target model 训练/对齐专用 draft checkpoint。


### 验证 Verification

&emsp;&emsp;验证阶段决定草稿里哪些 token 能留下来。最基础的两条准则是：

- `temperature=0`：用**贪心验证**，草稿必须和目标模型的 argmax 一致；
- `temperature>0`：用**拒绝采样**，按目标分布和草稿分布的比例接受/拒绝。
#### 贪心验证

&emsp;&emsp;贪心验证适用于 `temperature=0`。它的目标是：最终输出的每一个 token，都必须是目标模型在当前上下文下概率最大的 token。对第 $i$ 个草稿 token，目标模型取概率最大的 token：

$$
\tilde{x}_i=\arg\max q_i.
$$

&emsp;&emsp;如果草稿 token 正好等于这个 argmax，就接受；否则记第一个失败位置为 $c$，称为**分叉位置（bifurcation position）**，并用目标模型的 top-1 预测替换它：

$$
x_{t+c}\leftarrow\arg\max q_c.
$$

&emsp;&emsp;它后面的草稿全部丢弃，然后从修正后的位置继续生成。

<img src="投机解码（Speculative Decoding）/贪心验证原理图.png" alt="贪心验证原理图" style="width:80%; max-width:620px;">
<div style="text-align:center; color:#888; font-size:0.9em; margin-top:0.4em;">图 9：贪心验证。草稿必须与目标 argmax 一致，第一个不一致位置用目标 top-1 修正。</div>

&emsp;&emsp;贪心验证的优点是严格：它和直接用目标模型做 greedy decoding 的输出完全一致。缺点是要求太严：一个质量不错的草稿 token，只要不是目标模型的 top-1 就会被拒绝，接受率往往不高。于是出现了一些放松版本：SpecDec 只要求草稿落在目标模型的 top-k 候选里，BiLD 采用回滚策略，只有连续不匹配的 token 超过阈值才拒绝。

#### 拒绝采样

&emsp;&emsp;如果目标模型使用随机采样，就不能简单比较 argmax，而要用**拒绝采样（Rejection Sampling / Speculative Sampling）**。设草稿 token 为 $\tilde{x}_i$，目标模型分布为 $q_i$，草稿分布为 $p_i$，抽取一个均匀随机数 $r\sim U[0,1]$。

&emsp;&emsp;接受条件可以统一写成：

$$
r<\min\left(1,\frac{q_i(\tilde{x}_i)}{p_i(\tilde{x}_i)}\right).
$$

&emsp;&emsp;把它拆成两种情况会更直观：

**情况一：目标概率不低于草稿概率。** 也就是 $q_i(\tilde{x}_i)\ge p_i(\tilde{x}_i)$。此时接受概率是 $1$，拒绝概率是 $0$。目标模型比草稿模型更看好这个 token，直接接受。

**情况二：目标概率低于草稿概率。** 也就是 $q_i(\tilde{x}_i)\lt p_i(\tilde{x}_i)$。此时接受概率是 $q_i(\tilde{x}_i)/p_i(\tilde{x}_i)$，拒绝概率是 $1-q_i(\tilde{x}_i)/p_i(\tilde{x}_i)$。目标模型没那么看好这个 token，就按比例接受；否则拒绝。

&emsp;&emsp;换句话说：

- 如果目标模型对这个 token 的概率不低于草稿模型，说明草稿没有“过度自信”，无条件接受；
- 如果目标模型更不看好它，就只按 $q/p$ 的比例接受，避免草稿模型把自己偏好的 token 强塞给目标模型。

&emsp;&emsp;如果拒绝，就在位置 $c$ 从修正分布重新采样：

$$
x_{t+c}\sim\operatorname{norm}\left(\max\left(0,q_c-p_c\right)\right).
$$

&emsp;&emsp;其中 $\operatorname{norm}(\cdot)$ 表示归一化。令

$$
Z_c=\sum_v \max\left(0,q_c(v)-p_c(v)\right),
$$

&emsp;&emsp;那么拒绝后的采样分布就是：

$$
P\left(x\mid\text{reject}\right)
=\frac{\max\left(0,q_c(x)-p_c(x)\right)}{Z_c}.
$$

&emsp;&emsp;所以最终分布严格等于 $q(x)$。这就是投机采样“草稿模型再差，输出分布也不变”的原因：草稿差只影响接受率和速度，不影响正确性。
$$
P(x)
=\min\left(p(x),q(x)\right)
+\max\left(0,q(x)-p(x)\right)
=q(x).
$$

<pre style="background:#F8F9FA; border-left:4px solid #6C5CE7; padding:0.8em 1em; margin:0.8em 0; line-height:1.35; white-space:pre-wrap; font-family:inherit; font-size:0.85em; color:#333;">
<strong>Example:</strong>

<strong>LLM</strong> （目标模型）
P(A | u) = 0.8
P(B | u) = 0.15
P(C | u) = 0.05

<strong>SSM</strong> （草稿模型）
P(A | u) = 0.95
P(B | u) = 0.03
P(C | u) = 0.02

<strong>Step 1:</strong>
- 0.95 choose A, 0.8/0.95 accept A
- 0.03 choose B, 100% accept B
- 0.02 choose C, 100% accept C

<strong>Step 2: (Only if A is refused)</strong>
- Compute the residual (LLM - SSM):
A: 0.80 - 0.95 = -0.15 -> 0
B: 0.15 - 0.03 = 0.12
C: 0.05 - 0.02 = 0.03

- Normalize
A: 0%
B: 0.12/0.15 = 0.8
C: 0.03/0.15 = 0.2

<strong>Total probabilities:</strong>
- A: 0.95 * (0.8/0.95) = 0.8
- B: 0.03 + 0.95 * (1 - 0.8/0.95) * 0.8 = 0.15
  0.95 * (1 - 0.8/0.95) is the probability of choosing and refusing A
- C: 0.02 + 0.95 * (1 - 0.8/0.95) * 0.2 = 0.05
</pre>

<img src="投机解码（Speculative Decoding）/拒绝采样原理图.png" alt="拒绝采样原理图" style="width:90%; max-width:720px;">
<div style="text-align:center; color:#888; font-size:0.9em; margin-top:0.4em;">图 10：投机采样的一次迭代。</div>

#### 其他验证方式

&emsp;&emsp;贪心和拒绝采样之外，工程与研究中常见的变体可以简单归成几类：

- **截断 / 阈值验证**：在目标分布上做 top-k / top-p 截断，或按概率、熵、累计概率阈值接受；草稿落在截断集合或超过阈值就接受。实现简单、接受率高，但会改变输出分布，属于有损/近似。Medusa 的 typical acceptance、SGLang 默认 EAGLE 的阈值接受都属于这一类。
- **块验证**：把接受单位从单个 token 换成块/子块，保留最长通过验证的前缀，并在拒绝边界做残差修正。代表工作是 Block Verification；正确残差下可以保持目标分布。
- **多草稿**：一次提出多个独立候选，在候选之间做选择、耦合或最优传输；代表工作是 SpecTr、Multi-Draft、SpecHub。多画几条链并不自动无损，需要正确的 coupling/transport。
- **放松接受**：typical acceptance、top-k、阈值接受、FLy、relaxed acceptance。它们提高接受率、降低延迟，但输出分布不再严格等于目标分布，属于有损/近似。
- **执行方式**：tree attention、block kernel、KV/状态管理、动态草稿长度和调度。算法上“无损”不代表引擎工程执行时无损：vLLM 默认 standard rejection，SGLang 默认 EAGLE 阈值接受、严格 rejection 要显式开启，TensorRT-LLM 标准路径用 rejection、thinking 阶段可开 relaxed acceptance。

&emsp;&emsp;从使用范围看，截断/阈值验证在 EAGLE、Medusa 的默认实现里很常见，尤其是 SGLang 的 EAGLE 默认路径；但要求严格分布一致的部署仍以 standard rejection 或 block verification 为主。多草稿精确验证和 iterative refinement 更多出现在研究或特定场景。

&emsp;&emsp;验证的核心仍然是贪心与拒绝采样；其他方法多是在候选组织、接受单位或执行方式上做变化。判断方法是否无损要看它最终用的是哪种接受准则，以及拒绝后的残差修正是否覆盖完整词表。

### 投机解码的发展

&emsp;&emsp;把前面的方法放在一条线上，可以看到投机解码的三个演进方向：

- **草稿模型：从独立模型到贴着目标模型的小模块。** 早期用同系列或独立小模型做草稿；后来 EAGLE、Medusa、MTP 等方法直接复用目标模型的特征、hidden state、embedding/LM head，草稿器越来越像目标模型的一部分。
- **草稿组织：从一条线到树，再到块。** 最开始一次只验证一条草稿链（chain）；EAGLE-2/3、Medusa 等把多条共享前缀的候选组织成树（tree）；DFlash、DSpark 等块式方法一次生成一个草稿块（block），把并行粒度从“多个分支”推进到“整块并行”。
- **验证方式：从逐个 token 决定到整块一起决定。** 逐 token 接受/拒绝适合链式草稿；树形验证用 tree attention 一次验证多个分支；块验证则一次评估整块，保留最长通过前缀。目标都是同样的草稿能多收下几个 token。

<img src="投机解码（Speculative Decoding）/投机解码的发展.png" alt="投机解码的发展" style="width:100%; max-width:900px;">
<div style="text-align:center; color:#888; font-size:0.9em; margin-top:0.4em;">图 11：投机解码的发展：草稿模型从独立模型走向目标模型内模块，草稿组织从链到树再到块，验证从逐 token 走向整块。</div>

### 参考内容
#### 论文

- Xia et al. *Unlocking Efficiency in Large Language Model Inference: A Comprehensive Survey of Speculative Decoding.* ACL 2024 Findings. [arXiv:2401.07851](https://arxiv.org/abs/2401.07851)
- Leviathan et al. *Fast Inference from Transformers via Speculative Decoding.* ICML 2023. [arXiv:2211.17192](https://arxiv.org/abs/2211.17192)
- Chen et al. *Accelerating Large Language Model Decoding with Speculative Sampling.* 2023. [arXiv:2302.01318](https://arxiv.org/abs/2302.01318)
- Li et al. *EAGLE: Speculative Sampling Requires Rethinking Feature Uncertainty.* ICML 2024. [arXiv:2401.15077](https://arxiv.org/abs/2401.15077)
- Li et al. *EAGLE-2: Faster Inference of Language Models with Dynamic Draft Trees.* EMNLP 2024. [arXiv:2406.16858](https://arxiv.org/abs/2406.16858)
- Li et al. *EAGLE-3: Scaling up Inference Acceleration of Large Language Models via Training-Time Test.* 2025. [arXiv:2503.01840](https://arxiv.org/abs/2503.01840)
- Cai et al. *Medusa: Simple LLM Inference Acceleration Framework with Multiple Decoding Heads.* ICML 2024. [arXiv:2401.10774](https://arxiv.org/abs/2401.10774)
- Gloeckle et al. *Better & Faster Large Language Models via Multi-token Prediction.* ICML 2024. [arXiv:2404.19737](https://arxiv.org/abs/2404.19737)
- Stewart et al. *The N-Grammys: Accelerating Autoregressive Inference with Learning-Free Batched Speculation.* 2024. [arXiv:2411.03786](https://arxiv.org/abs/2411.03786)
- Saxena. *Prompt Lookup Decoding.* [GitHub](https://github.com/apoorvumang/prompt-lookup-decoding)
- Sun et al. *Block Verification Accelerates Speculative Decoding.* ICLR 2025. [arXiv:2403.10444](https://arxiv.org/abs/2403.10444)
- He et al. *REST: Retrieval-Based Speculative Decoding.* NAACL 2024. [arXiv:2311.08252](https://arxiv.org/abs/2311.08252)
#### 博客
- gogongxt. *投机 01 · 算法总览：Medusa、EAGLE 与 MTP*. [https://gogongxt.com/posts/99587e5b](https://gogongxt.com/posts/99587e5b)
- SpecInfer（推测解码/投机解码）论文解读 https://www.bilibili.com/video/BV1KZFYzXEtp/
- 投机解码相关视频（Bilibili）：https://www.bilibili.com/video/BV1CvkDzzEq2
- The Frontier of Lossless Verification in Speculative Decoding https://zhouyuxuanyx.github.io/2026/12/28/speculative-decoding-lossless-verification.html