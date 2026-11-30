---
title: 投机解码（Speculative Decoding）
date: 2026-11-30
updated: 
home_cover: 投机解码示意图.jpg
home_cover_height: 200
mathjax: true
---

&emsp;&emsp;投机解码（Speculative Decoding）是一种在不改变大模型输出分布的前提下，加速自回归生成的技术。它用一个小而快的模型先“猜”出若干个后续 token，再让大模型并行验证这些候选，从而把串行的逐 token 生成变成“草稿 + 并行验证”。

<img src="投机解码（Speculative Decoding）/投机解码示意图.jpg" alt="投机解码流程" style="width:90%; max-width:900px;">

### 核心思想

&emsp;&emsp;标准自回归解码每次只生成一个 token，大模型需要串行执行很多次前向计算，推理速度受限于显存带宽和解码步数。投机解码引入两个模型：

- **草稿模型（draft model）**：参数量小、速度快，负责连续生成 $\gamma$ 个候选 token；
- **目标模型（target model）**：也就是原本的大模型，负责一次性并行验证这些候选。

&emsp;&emsp;如果草稿模型猜得足够准，大模型一次前向就能接受多个 token，从而减少解码步数；如果猜错，则回退到第一个不一致的位置，保证最终输出仍然来自目标模型。

### 草稿与验证

&emsp;&emsp;假设当前已经生成了前缀 $x_1,\dots,x_i$。草稿模型自回归地生成：

$$
x_{i+1},\dots,x_{i+\gamma} \sim M_q
$$

&emsp;&emsp;目标模型 $M_p$ 则把原前缀和草稿 token 拼在一起，并行计算每个位置的下一 token 分布。这样一次前向就能得到 $\gamma+1$ 组概率，而不是逐 token 调用 $\gamma$ 次大模型。

### 接受与回退

&emsp;&emsp;验证阶段会逐个比较草稿 token 与目标模型的采样结果，并按概率接受候选。只要某个位置被拒绝，后面的草稿 token 全部丢弃，再从这个位置重新采样。经过接受/拒绝校正后，最终序列的分布与直接使用目标模型采样完全一致，因此投机解码是**无损加速**。

### 加速比

&emsp;&emsp;实际加速比主要取决于两个因素：

- **接受率**：草稿模型与目标模型越接近，候选越容易被接受；
- **草稿长度** $\gamma$：太短收益有限，太长会浪费验证计算。

&emsp;&emsp;常见做法是根据任务和硬件调节 $\gamma$，或者动态预测合适的草稿长度。

### 常见变体

- **Speculative Sampling**：独立训练小模型作为草稿模型；
- **Self-Speculative Decoding**：复用目标模型的部分层或中间结果做草稿；
- **Medusa / EAGLE**：通过额外的预测头或特征层并行生成候选；
- **Speculative Diffusion Decoding**：用扩散模型并行生成草稿 token，再交给目标模型验证。

### 参考论文

- Leviathan et al., *Fast Inference from Transformers via Speculative Decoding*
- Chen et al., *Accelerating Large Language Model Decoding with Speculative Sampling*
