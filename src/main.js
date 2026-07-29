const {
  Notice,
  Plugin,
  PluginSettingTab,
  Setting,
  TFile,
  normalizePath,
  requestUrl,
} = require("obsidian");

const DEFAULT_SETTINGS = {
  enabled: true,
  apiUrl: "https://api.deepseek.com/chat/completions",
  apiKey: "",
  model: "deepseek-v4-flash",
  inboxFolder: "00 收件箱",
  destinationFolder: "05 资料仓库",
  archiveFolder: "99 归档",
  experienceCardFolder: "04 经验卡片",
  settleSeconds: 15,
  maxContentChars: 30000,
};

const DESTINATIONS = new Set([
  "项目",
  "领域",
  "经验卡片",
  "资料仓库",
  "归档或删除",
]);

const BLOCK_START = "<!-- inbox-ai:start -->";
const BLOCK_END = "<!-- inbox-ai:end -->";
const CONFIRM_PATTERN = /^>\s*-\s*\[[xX]\]\s*我已确认这个分类\s*$/m;

class InboxAIProcessorPlugin extends Plugin {
  async onload() {
    await this.loadSettings();
    this.processing = new Set();
    this.timers = new Map();
    this.confirmTimers = new Map();
    this.confirming = new Set();
    this.missingKeyNotified = false;

    this.addSettingTab(new InboxAIProcessorSettingTab(this.app, this));

    this.addCommand({
      id: "process-current-note",
      name: "AI 初筛当前收件箱笔记",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        const canRun = this.isInboxNote(file);
        if (!checking && canRun) {
          void this.processFile(file, false, true);
        }
        return canRun;
      },
    });

    this.addCommand({
      id: "reprocess-current-note",
      name: "重新 AI 初筛当前收件箱笔记",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        const canRun = this.isInboxNote(file);
        if (!checking && canRun) {
          void this.processFile(file, true, true);
        }
        return canRun;
      },
    });

    this.addCommand({
      id: "process-all-pending",
      name: "AI 初筛全部待处理收件箱笔记",
      callback: () => void this.processAllPending(true),
    });

    this.addCommand({
      id: "accept-current-suggestion",
      name: "接受当前笔记的 AI 分类建议",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        const cache = file ? this.app.metadataCache.getFileCache(file) : null;
        const canRun = this.isInboxNote(file) && cache?.frontmatter?.ai_status === "suggested";
        if (!checking && canRun) {
          void this.acceptSuggestion(file, true);
        }
        return canRun;
      },
    });

    this.registerEvent(
      this.app.vault.on("create", (file) => {
        if (this.settings.enabled && this.isInboxNote(file)) {
          this.schedule(file.path);
        }
      }),
    );

    this.registerEvent(
      this.app.vault.on("modify", (file) => {
        if (this.isInboxNote(file)) {
          this.scheduleConfirmation(file.path);
          if (this.settings.enabled) {
            this.schedule(file.path);
          }
        }
      }),
    );

    this.app.workspace.onLayoutReady(() => {
      if (this.settings.enabled && this.settings.apiKey) {
        void this.processAllPending(false);
      }
    });

    this.register(() => {
      for (const timer of this.timers.values()) {
        window.clearTimeout(timer);
      }
      this.timers.clear();
      for (const timer of this.confirmTimers.values()) {
        window.clearTimeout(timer);
      }
      this.confirmTimers.clear();
    });
  }

  onunload() {
    for (const timer of this.timers.values()) {
      window.clearTimeout(timer);
    }
    for (const timer of this.confirmTimers.values()) {
      window.clearTimeout(timer);
    }
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  isInboxNote(file) {
    if (!(file instanceof TFile) || file.extension !== "md") {
      return false;
    }

    const folder = normalizePath(this.settings.inboxFolder).replace(/\/$/, "");
    if (file.parent?.path !== folder) {
      return false;
    }

    return file.basename !== "收件箱处理规则";
  }

  schedule(path) {
    const existing = this.timers.get(path);
    if (existing) {
      window.clearTimeout(existing);
    }

    const delay = Math.max(5, Number(this.settings.settleSeconds) || 15) * 1000;
    const timer = window.setTimeout(() => {
      this.timers.delete(path);
      const file = this.app.vault.getAbstractFileByPath(path);
      if (file instanceof TFile) {
        void this.processFile(file, false, false);
      }
    }, delay);

    this.timers.set(path, timer);
  }

  scheduleConfirmation(path) {
    const existing = this.confirmTimers.get(path);
    if (existing) {
      window.clearTimeout(existing);
    }

    const timer = window.setTimeout(() => {
      this.confirmTimers.delete(path);
      const file = this.app.vault.getAbstractFileByPath(path);
      if (file instanceof TFile) {
        void this.checkConfirmation(file);
      }
    }, 600);

    this.confirmTimers.set(path, timer);
  }

  async checkConfirmation(file) {
    if (!this.isInboxNote(file) || this.confirming.has(file.path)) {
      return;
    }

    const cache = this.app.metadataCache.getFileCache(file);
    if (cache?.frontmatter?.ai_status !== "suggested") {
      return;
    }

    const raw = await this.app.vault.read(file);
    if (CONFIRM_PATTERN.test(raw)) {
      await this.acceptSuggestion(file, false);
    }
  }

  async acceptSuggestion(file, manual) {
    if (!this.isInboxNote(file) || this.confirming.has(file.path)) {
      return false;
    }

    const cache = this.app.metadataCache.getFileCache(file);
    const frontmatter = cache?.frontmatter || {};
    if (frontmatter.ai_status !== "suggested") {
      if (manual) {
        new Notice("当前笔记没有待确认的 AI 分类建议");
      }
      return false;
    }

    const destination = String(frontmatter.suggested_destination || "").trim();
    if (!DESTINATIONS.has(destination)) {
      new Notice(`无法确认：未知分类“${destination || "空"}”`);
      return false;
    }

    const originalPath = file.path;
    let experienceCard = null;
    this.confirming.add(originalPath);
    try {
      const raw = await this.app.vault.read(file);
      const details = this.extractSuggestionDetails(raw, frontmatter);
      const targetFolder =
        destination === "归档或删除"
          ? this.settings.archiveFolder
          : this.settings.destinationFolder;
      await this.ensureFolder(targetFolder);

      await this.app.fileManager.processFrontMatter(file, (metadata) => {
        metadata.ai_status = "processing";
        metadata.confirmed_destination = destination;
        metadata.confirmed_at = new Date().toISOString();
        if (details.relatedTarget) {
          metadata.related_to = `[[${details.relatedTarget}]]`;
        }
      });

      if (destination === "经验卡片") {
        experienceCard = await this.createExperienceCard(file, details);
        await this.app.fileManager.processFrontMatter(file, (metadata) => {
          metadata.type = "resource";
          metadata.status = "active";
          metadata.derived_card = `[[${experienceCard.basename}]]`;
        });
      } else {
        await this.app.fileManager.processFrontMatter(file, (metadata) => {
          metadata.type = this.typeForDestination(destination);
          metadata.status = destination === "归档或删除" ? "archived" : "active";
        });
      }

      await this.app.fileManager.processFrontMatter(file, (metadata) => {
        metadata.ai_status = "confirmed";
      });

      const finalPath = await this.uniquePath(targetFolder, file.basename, "md");
      await this.app.fileManager.renameFile(file, finalPath);

      const message = experienceCard
        ? `已归档原文并生成经验卡片：${experienceCard.basename}`
        : `已确认并移动到 ${targetFolder}`;
      new Notice(message, 6000);
      return true;
    } catch (error) {
      console.error("确认 AI 分类失败", error);
      if (experienceCard instanceof TFile) {
        await this.app.fileManager.trashFile(experienceCard);
      }
      if (this.app.vault.getAbstractFileByPath(file.path) === file) {
        await this.app.fileManager.processFrontMatter(file, (metadata) => {
          metadata.ai_status = "error";
          metadata.ai_error = this.errorMessage(error);
          delete metadata.derived_card;
        });
      }
      new Notice(`自动归档失败：${this.errorMessage(error)}`, 8000);
      return false;
    } finally {
      this.confirming.delete(originalPath);
      this.confirming.delete(file.path);
    }
  }

  extractSuggestionDetails(raw, frontmatter) {
    const blockMatch = raw.match(
      /<!-- inbox-ai:start -->([\s\S]*?)<!-- inbox-ai:end -->/,
    );
    const block = blockMatch?.[1] || "";
    const oldSummary = this.matchCalloutBulletSection(block, "核心要点");
    const coreClaim =
      String(frontmatter.ai_core_claim || frontmatter.ai_value || "").trim() ||
      this.matchCalloutField(block, "核心判断") ||
      this.matchCalloutField(block, "一句话价值");
    const nextAction =
      String(frontmatter.ai_next_action || "").trim() ||
      this.matchCalloutField(block, "下一步") ||
      this.normalizeStringList(frontmatter.ai_action_steps, 1)[0] ||
      "";

    return {
      coreClaim,
      mechanism:
        String(frontmatter.ai_mechanism || "").trim() ||
        this.matchCalloutField(block, "因果机制"),
      transferableInsight:
        String(frontmatter.ai_transferable_insight || "").trim() ||
        this.matchCalloutField(block, "可迁移原则"),
      personalRelevance:
        String(frontmatter.ai_personal_relevance || "").trim() ||
        this.matchCalloutField(block, "对我的意义"),
      evidence: this.normalizeStringList(
        frontmatter.ai_evidence || oldSummary,
        4,
      ),
      useWhen: this.normalizeStringList(frontmatter.ai_use_when, 4),
      triggerSignals: this.normalizeStringList(
        frontmatter.ai_trigger_signals,
        4,
      ),
      actionSteps: this.normalizeStringList(
        frontmatter.ai_action_steps || nextAction,
        4,
      ),
      limitations:
        String(frontmatter.ai_limitations || "").trim() ||
        this.matchCalloutField(block, "适用边界"),
      reason:
        String(frontmatter.ai_reason || "").trim() ||
        this.matchCalloutField(block, "判断理由"),
      nextAction,
      relatedTarget:
        String(frontmatter.suggested_target || "").trim() ||
        this.matchCalloutLink(block, "关联建议"),
      tags: this.normalizeStringList(frontmatter.ai_tags, 5),
    };
  }

  matchCalloutField(block, label) {
    const match = block.match(
      new RegExp(`^>\\s*\\*\\*${this.escapeRegex(label)}\\*\\*：(.+)$`, "m"),
    );
    return match?.[1]?.trim() || "";
  }

  matchCalloutLink(block, label) {
    const match = block.match(
      new RegExp(
        `^>\\s*\\*\\*${this.escapeRegex(label)}\\*\\*：\\[\\[([^\\]]+)\\]\\]`,
        "m",
      ),
    );
    return match?.[1]?.trim() || "";
  }

  matchCalloutBulletSection(block, label) {
    const match = block.match(
      new RegExp(
        `^>\\s*\\*\\*${this.escapeRegex(label)}\\*\\*\\s*$([\\s\\S]*?)(?=^>\\s*\\*\\*|^>\\s*-\\s*\\[[ xX]\\]|(?![\\s\\S]))`,
        "m",
      ),
    );
    if (!match) {
      return [];
    }

    return [...match[1].matchAll(/^>\s*-\s+(.+)$/gm)]
      .map((item) => item[1].trim())
      .filter(Boolean)
      .slice(0, 5);
  }

  normalizeStringList(value, maxItems = 4) {
    const items = Array.isArray(value) ? value : value ? [value] : [];
    return items
      .map(String)
      .map((item) => item.trim())
      .filter(Boolean)
      .slice(0, maxItems);
  }

  async createExperienceCard(sourceFile, details) {
    const folder = this.settings.experienceCardFolder;
    await this.ensureFolder(folder);

    const titleSource = details.coreClaim || sourceFile.basename;
    const title = this.safeFileName(
      titleSource.replace(/[。！？.!?]+$/, "").slice(0, 72),
    );
    const path = await this.uniquePath(folder, title || sourceFile.basename, "md");
    const sourceLink = `[[${sourceFile.basename}]]`;
    const experienceArea = this.resolveExperienceArea(details.relatedTarget);
    const relatedLine = details.relatedTarget
      ? `related: "[[${details.relatedTarget}]]"\n`
      : "";
    const areaLine = experienceArea
      ? `area: "${this.escapeYaml(experienceArea)}"\n`
      : "area:\n";
    const tags = details.tags.length
      ? `tags:\n${details.tags.map((tag) => `  - "${this.escapeYaml(tag)}"`).join("\n")}\n`
      : "";
    const useWhenFrontmatter = details.useWhen.length
      ? `use_when:\n${details.useWhen.map((item) => `  - "${this.escapeYaml(item)}"`).join("\n")}\n`
      : "";
    const triggerFrontmatter = details.triggerSignals.length
      ? `trigger_signals:\n${details.triggerSignals.map((item) => `  - "${this.escapeYaml(item)}"`).join("\n")}\n`
      : "";
    const evidence = details.evidence.length
      ? details.evidence.map((item) => `- ${item}`).join("\n")
      : "- 待补充";
    const useWhen = details.useWhen.length
      ? details.useWhen.map((item) => `- ${item}`).join("\n")
      : "- 遇到与核心判断相似的决策或执行场景时，先检查这条机制是否成立。";
    const triggerSignals = details.triggerSignals.length
      ? details.triggerSignals.map((item) => `- ${item}`).join("\n")
      : "- 已经出现问题，但只能描述感受，无法指出具体机制。";
    const actionSteps = details.actionSteps.length
      ? details.actionSteps.map((item, index) => `${index + 1}. ${item}`).join("\n")
      : `1. ${details.nextAction || "选择一个真实场景，按这条原则完成一次可观察的行动。"}`;
    const content = `---
type: experience
status: draft
${areaLine}${relatedLine}created: ${this.today()}
source: "${sourceLink}"
generated_by: inbox-ai-processor
${useWhenFrontmatter}${triggerFrontmatter}${tags}---
# ${title}

## 核心判断

${details.coreClaim || title}

## 为什么成立

${details.mechanism || "待补充这条判断成立的因果链。"}

## 可迁移原则

${details.transferableInsight || details.coreClaim || title}

## 什么时候调用

### 适用情境

${useWhen}

### 触发信号

${triggerSignals}

## 怎么用

${actionSteps}

## 适用边界

${details.limitations || "待补充这条原则不成立的前提、反例或风险。"}

## 证据与原案例

${evidence}

## 与我当前目标的关系

${details.personalRelevance || details.reason || "待确认它与当前项目或长期领域的具体关系。"}

## 我的改写

> 不看原文，用自己的话重新写一遍核心判断和因果机制。

待补充。

## 我的场景

- 我会在什么真实情境中遇到它：
- 一个可能推翻它的反例：

## 实际验证

| 日期 | 场景 | 采取的动作 | 结果 | 修正后的判断 |
| --- | --- | --- | --- | --- |
|  |  |  |  |  |

## 来自哪里

- ${sourceLink}
${details.relatedTarget ? `- [[${details.relatedTarget}]]` : ""}

## 下次行动

- [ ] ${details.nextAction || "结合自己的场景补充一个具体行动。"}

## 激活条件

- [ ] 已用自己的话改写结论
- [ ] 已写出一个自己的真实场景或反例
- [ ] 已实际使用至少一次
- [ ] 已根据结果修正判断，可以把 \`status\` 改为 \`active\`
`;

    return await this.app.vault.create(path, content);
  }

  resolveExperienceArea(relatedTarget) {
    if (!relatedTarget) {
      return "";
    }

    const targetFile = this.app.metadataCache.getFirstLinkpathDest(relatedTarget, "");
    if (!(targetFile instanceof TFile)) {
      return relatedTarget;
    }

    if (targetFile.path.startsWith("03 领域/")) {
      return targetFile.basename;
    }

    if (targetFile.path.startsWith("02 项目/")) {
      const area = this.app.metadataCache.getFileCache(targetFile)?.frontmatter?.area;
      const firstArea = Array.isArray(area) ? area[0] : area;
      return this.cleanWikiLink(firstArea);
    }

    return relatedTarget;
  }

  cleanWikiLink(value) {
    return String(value || "")
      .replace(/^["']|["']$/g, "")
      .replace(/^\[\[/, "")
      .replace(/\]\]$/, "")
      .split("|")[0]
      .trim();
  }

  typeForDestination(destination) {
    if (destination === "项目" || destination === "领域" || destination === "资料仓库") {
      return "resource";
    }
    return "archive";
  }

  async ensureFolder(path) {
    const normalized = normalizePath(path);
    if (!this.app.vault.getAbstractFileByPath(normalized)) {
      await this.app.vault.createFolder(normalized);
    }
  }

  async uniquePath(folder, basename, extension) {
    const safeName = this.safeFileName(basename) || "未命名";
    let candidate = normalizePath(`${folder}/${safeName}.${extension}`);
    let counter = 1;
    while (this.app.vault.getAbstractFileByPath(candidate)) {
      candidate = normalizePath(`${folder}/${safeName} ${counter}.${extension}`);
      counter += 1;
    }
    return candidate;
  }

  safeFileName(value) {
    return String(value || "")
      .replace(/[\\/:*?"<>|#[\]^]/g, "_")
      .replace(/\s+/g, " ")
      .replace(/^[.\s]+|[.\s]+$/g, "")
      .trim();
  }

  escapeYaml(value) {
    return String(value || "").replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  }

  today() {
    const date = new Date();
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }

  async processAllPending(showNotice) {
    if (!this.ensureApiKey(showNotice)) {
      return;
    }

    const files = this.app.vault
      .getMarkdownFiles()
      .filter((file) => this.isInboxNote(file))
      .sort((a, b) => a.stat.ctime - b.stat.ctime);

    let processed = 0;
    for (const file of files) {
      const didProcess = await this.processFile(file, false, false);
      if (didProcess) {
        processed += 1;
      }
    }

    if (showNotice) {
      new Notice(
        processed > 0
          ? `收件箱 AI 初筛完成：${processed} 篇`
          : "没有需要 AI 初筛的收件箱笔记",
      );
    }
  }

  ensureApiKey(showNotice) {
    if (this.settings.apiKey?.trim()) {
      return true;
    }

    if (showNotice || !this.missingKeyNotified) {
      new Notice("请先在“收件箱 AI 初筛”设置中填写 DeepSeek API key");
      this.missingKeyNotified = true;
    }
    return false;
  }

  async processFile(file, force, showNotice) {
    if (!this.isInboxNote(file) || this.processing.has(file.path)) {
      return false;
    }
    if (!this.ensureApiKey(showNotice)) {
      return false;
    }

    const cache = this.app.metadataCache.getFileCache(file);
    if (!force && cache?.frontmatter?.ai_processed === true) {
      return false;
    }

    this.processing.add(file.path);
    try {
      const raw = await this.app.vault.read(file);
      const prepared = this.prepareContent(raw);
      if (prepared.length < 80) {
        return false;
      }

      if (showNotice) {
        new Notice(`正在 AI 初筛：${file.basename}`);
      }

      const result = await this.analyze(file.basename, prepared);
      await this.app.vault.process(file, (content) =>
        this.insertResultBlock(content, result),
      );
      await this.app.fileManager.processFrontMatter(file, (frontmatter) => {
        if (!frontmatter.type) {
          frontmatter.type = "inbox";
        }
        if (!frontmatter.status) {
          frontmatter.status = "raw";
        }
        frontmatter.ai_status = "suggested";
        frontmatter.ai_processed = true;
        frontmatter.ai_processed_at = new Date().toISOString();
        frontmatter.suggested_destination = result.destination;
        frontmatter.suggested_target = result.related_target || "";
        frontmatter.ai_value = result.core_claim;
        frontmatter.ai_core_claim = result.core_claim;
        frontmatter.ai_mechanism = result.mechanism;
        frontmatter.ai_transferable_insight = result.transferable_insight;
        frontmatter.ai_personal_relevance = result.personal_relevance;
        frontmatter.ai_evidence = result.evidence;
        frontmatter.ai_use_when = result.use_when;
        frontmatter.ai_trigger_signals = result.trigger_signals;
        frontmatter.ai_action_steps = result.action_steps;
        frontmatter.ai_limitations = result.limitations;
        frontmatter.ai_reason = result.reason;
        frontmatter.ai_next_action = result.next_action;
        frontmatter.ai_tags = result.tags;
      });

      if (showNotice) {
        new Notice(`AI 初筛完成：${file.basename}`);
      }
      return true;
    } catch (error) {
      console.error("收件箱 AI 初筛失败", error);
      new Notice(`AI 初筛失败：${file.basename}\n${this.errorMessage(error)}`, 8000);
      return false;
    } finally {
      this.processing.delete(file.path);
    }
  }

  prepareContent(raw) {
    let content = raw
      .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "")
      .replace(/<!-- inbox-ai:start -->[\s\S]*?<!-- inbox-ai:end -->\r?\n?/g, "")
      .replace(/!\[\[[^\]]+\]\]/g, "")
      .replace(/!\[[^\]]*]\([^)]*\)/g, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();

    const maxChars = Math.max(4000, Number(this.settings.maxContentChars) || 30000);
    if (content.length <= maxChars) {
      return content;
    }

    const tailChars = Math.min(5000, Math.floor(maxChars / 4));
    const headChars = maxChars - tailChars;
    return `${content.slice(0, headChars)}\n\n[中间内容因长度限制省略]\n\n${content.slice(-tailChars)}`;
  }

  async analyze(title, content) {
    const context = await this.getKnowledgeContext();
    const systemPrompt = `你是个人知识管理系统的知识提炼与初筛助手。
你的任务不是复述文章，而是把外部内容加工成以后能被调用的判断、机制和行动。
请根据文章内容返回严格 JSON，不要输出 Markdown 或额外解释。

先在内部完成以下思考，再输出结果：
1. 作者最重要、最具体、可被检验的判断是什么？
2. 这个判断通过什么因果链成立？
3. 哪一部分能够迁移到其他场景，而不只是这篇文章的案例？
4. 用户在什么具体情境下应该想起这条知识？当时会出现什么可观察信号？
5. 用户应该采取什么动作？什么时候不应该使用这条知识？
6. 这条内容与用户现有项目或领域的真实目标有什么关系？

分类只能选择以下一个：
- 项目：能直接服务当前有明确结果和截止目标的事项。
- 领域：能增强需要长期维护的能力、责任或关注方向。
- 经验卡片：文章中已有清晰、可复用、可行动的结论，值得进一步提炼。
- 资料仓库：有参考价值，但目前主要作为外部资料保存。
- 归档或删除：价值很低、重复、过时，或与当前方向无关。

JSON 格式：
{
  "core_claim": "用明确判断句写出最值得保留的结论",
  "mechanism": "用A导致B、B再导致C的方式说明因果机制",
  "transferable_insight": "脱离原案例后仍可复用的原则",
  "personal_relevance": "这条知识对用户当前目标的具体影响",
  "evidence": ["支持结论的案例、数据或事实1", "证据2"],
  "use_when": ["适合调用这条知识的具体情境1", "情境2"],
  "trigger_signals": ["出现什么现象时应该想起它1", "信号2"],
  "action_steps": ["第一步做什么", "第二步做什么", "第三步做什么"],
  "limitations": "适用边界、反例或仍需验证的部分",
  "destination": "五个分类之一",
  "reason": "一句话分类理由",
  "next_action": "结合用户当前目标，24小时内能完成的最小动作",
  "related_target": "最相关的现有项目或领域名称，没有则为空字符串",
  "tags": ["最多5个中文标签"]
}

要求：
- core_claim 必须是具体判断，不要写成“本文介绍了”“提供参考”“值得学习”。
- mechanism 必须包含因果关系，不得只是换一种说法重复 core_claim。
- transferable_insight 必须能用于至少两个不同场景。
- personal_relevance 必须引用用户现有项目或领域的真实目标；无法关联时说明为什么值得暂存。
- evidence 保留 2 到 4 条原文中的具体事实，不要把观点伪装成证据。
- use_when、trigger_signals、action_steps 各返回 2 到 4 条，每条都要具体可观察或可执行。
- limitations 必须指出边界、前提、反例或尚未验证之处，不能写“因人而异”。
- next_action 禁止使用“整理、梳理、学习、思考、关注、纳入素材库”等无法验收的空泛动词。
- next_action 必须能在当前时间起 24 小时内完成，并包含具体产物或完成标准；禁止写“本周内”“近期”“之后”。
- core_claim、mechanism、transferable_insight、personal_relevance、limitations 各不超过 120 个字。
- reason、next_action 各不超过 100 个字。
- related_target 只能从提供的现有项目或领域中选择，无法匹配就返回空字符串。
- tags 使用稳定主题词，不要使用“文章”“资料”“知识”等空泛标签。

禁止使用这些空话：
“提供参考”“值得学习”“具有启发意义”“有助于提升”“可以指导实践”“值得进一步思考”。
每个价值判断都应尽量包含：具体对象、因果机制、使用场景。`;

    const userPrompt = `用户现有项目与领域：
${JSON.stringify(context, null, 2)}

标题：${title}

正文：
${content}`;

    const response = await requestUrl({
      url: this.settings.apiUrl.trim(),
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.settings.apiKey.trim()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: this.settings.model.trim(),
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
        response_format: { type: "json_object" },
        max_tokens: 2400,
        stream: false,
      }),
      throw: false,
    });

    if (response.status < 200 || response.status >= 300) {
      const detail =
        response.json?.error?.message ||
        response.text?.slice(0, 300) ||
        `HTTP ${response.status}`;
      throw new Error(detail);
    }

    const text = response.json?.choices?.[0]?.message?.content;
    if (!text) {
      throw new Error("DeepSeek 没有返回内容");
    }

    return this.validateResult(this.parseJson(text));
  }

  async getKnowledgeContext() {
    const projects = [];
    const areas = [];

    for (const file of this.app.vault.getMarkdownFiles()) {
      const isProject = file.path.startsWith("02 项目/");
      const isArea = file.path.startsWith("03 领域/");
      if ((!isProject && !isArea) || file.basename.endsWith("索引")) {
        continue;
      }

      const frontmatter =
        this.app.metadataCache.getFileCache(file)?.frontmatter || {};
      if (frontmatter.status === "archived") {
        continue;
      }

      const raw = await this.app.vault.cachedRead(file);
      const context = raw
        .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "")
        .replace(/```dataview[\s\S]*?```/g, "")
        .replace(/\n{3,}/g, "\n\n")
        .trim()
        .slice(0, 1800);
      const entry = {
        name: file.basename,
        status: String(frontmatter.status || "active"),
        context,
      };

      if (isProject) {
        projects.push(entry);
      } else {
        areas.push(entry);
      }
    }

    return {
      projects: projects.slice(0, 20),
      areas: areas.slice(0, 20),
    };
  }

  parseJson(text) {
    const cleaned = text
      .trim()
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/, "");
    return JSON.parse(cleaned);
  }

  validateResult(value) {
    if (!value || typeof value !== "object") {
      throw new Error("AI 返回格式无效");
    }
    if (!DESTINATIONS.has(value.destination)) {
      throw new Error(`AI 返回了未知分类：${value.destination || "空"}`);
    }

    const coreClaim = this.limitText(value.core_claim, 180);
    if (!coreClaim) {
      throw new Error("AI 返回的核心判断为空");
    }

    return {
      core_claim: coreClaim,
      mechanism: this.limitText(value.mechanism, 240),
      transferable_insight: this.limitText(value.transferable_insight, 180),
      personal_relevance: this.limitText(value.personal_relevance, 180),
      evidence: this.limitList(value.evidence, 4, 180),
      use_when: this.limitList(value.use_when, 4, 160),
      trigger_signals: this.limitList(value.trigger_signals, 4, 140),
      action_steps: this.limitList(value.action_steps, 4, 160),
      limitations: this.limitText(value.limitations, 180),
      destination: value.destination,
      reason: this.limitText(value.reason, 140),
      next_action: this.limitText(value.next_action, 160),
      related_target: this.limitText(value.related_target, 80),
      tags: this.limitList(value.tags, 5, 24),
    };
  }

  limitText(value, maxLength) {
    return String(value || "").replace(/\s+/g, " ").trim().slice(0, maxLength);
  }

  limitList(value, maxItems, maxLength) {
    return this.normalizeStringList(value, maxItems)
      .map((item) => this.limitText(item, maxLength))
      .filter(Boolean);
  }

  formatCalloutList(items, fallback) {
    const values = items.length ? items : [fallback];
    return values.map((item) => `> - ${item}`).join("\n");
  }

  insertResultBlock(raw, result) {
    const oldBlock = new RegExp(
      `${this.escapeRegex(BLOCK_START)}[\\s\\S]*?${this.escapeRegex(BLOCK_END)}\\r?\\n?`,
      "g",
    );
    const withoutOldBlock = raw.replace(oldBlock, "");
    const targetLine = result.related_target
      ? `\n> **关联建议**：[[${result.related_target}]]`
      : "";
    const tagsLine = result.tags.length > 0
      ? `\n> **主题标签**：${result.tags.map((tag) => `#${tag.replace(/\s+/g, "-")}`).join(" ")}`
      : "";
    const evidenceLines = this.formatCalloutList(
      result.evidence,
      "原文没有给出可核验的具体证据。",
    );
    const useWhenLines = this.formatCalloutList(
      result.use_when,
      "遇到相似问题时，先检查因果机制是否成立。",
    );
    const triggerLines = this.formatCalloutList(
      result.trigger_signals,
      "出现与核心判断直接相关的可观察现象。",
    );
    const actionLines = this.formatCalloutList(
      result.action_steps,
      result.next_action || "结合真实场景完成一次验证。",
    );
    const block = `${BLOCK_START}
> [!abstract] AI 初筛
> **核心判断**：${result.core_claim}
> **因果机制**：${result.mechanism || "待验证"}
> **可迁移原则**：${result.transferable_insight || result.core_claim}
> **对我的意义**：${result.personal_relevance || "暂未与当前目标建立明确联系"}
>
> **何时使用**
${useWhenLines}
>
> **触发信号**
${triggerLines}
>
> **怎么做**
${actionLines}
>
> **原文证据**
${evidenceLines}
>
> **适用边界**：${result.limitations || "尚未识别，需要在实践中验证"}
>
> **建议去向**：${result.destination}
> **判断理由**：${result.reason}${targetLine}
> **下一步**：${result.next_action}${tagsLine}
>
> - [ ] 我已确认这个分类
${BLOCK_END}`;

    const frontmatterMatch = withoutOldBlock.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/);
    if (!frontmatterMatch) {
      return `${block}\n\n${withoutOldBlock.trimStart()}`;
    }

    const frontmatter = frontmatterMatch[0].replace(/\s*$/, "");
    const body = withoutOldBlock.slice(frontmatterMatch[0].length).trimStart();
    return `${frontmatter}\n\n${block}\n\n${body}`;
  }

  escapeRegex(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  errorMessage(error) {
    if (error instanceof Error) {
      return error.message;
    }
    return String(error);
  }
}

class InboxAIProcessorSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl)
      .setName("自动处理")
      .setDesc("新 Markdown 笔记进入收件箱后，自动生成 AI 初筛建议。")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.enabled)
          .onChange(async (value) => {
            this.plugin.settings.enabled = value;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("DeepSeek API key")
      .setDesc("仅保存在当前 vault 的插件配置中，不会写入笔记正文。")
      .addText((text) => {
        text.inputEl.type = "password";
        text
          .setPlaceholder("sk-...")
          .setValue(this.plugin.settings.apiKey)
          .onChange(async (value) => {
            this.plugin.settings.apiKey = value.trim();
            this.plugin.missingKeyNotified = false;
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName("API URL")
      .setDesc("DeepSeek Chat Completions 完整地址。")
      .addText((text) =>
        text
          .setValue(this.plugin.settings.apiUrl)
          .onChange(async (value) => {
            this.plugin.settings.apiUrl = value.trim();
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("模型")
      .setDesc("默认使用速度和成本更适合初筛的 deepseek-v4-flash。")
      .addDropdown((dropdown) =>
        dropdown
          .addOption("deepseek-v4-flash", "deepseek-v4-flash")
          .addOption("deepseek-v4-pro", "deepseek-v4-pro")
          .setValue(this.plugin.settings.model)
          .onChange(async (value) => {
            this.plugin.settings.model = value;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("收件箱目录")
      .setDesc("只处理该目录直属的 Markdown 文件。")
      .addText((text) =>
        text
          .setValue(this.plugin.settings.inboxFolder)
          .onChange(async (value) => {
            this.plugin.settings.inboxFolder = normalizePath(value.trim());
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("整理目标目录")
      .setDesc("确认项目、领域、经验卡片或资料仓库分类后，原文移动到这里。")
      .addText((text) =>
        text
          .setValue(this.plugin.settings.destinationFolder)
          .onChange(async (value) => {
            this.plugin.settings.destinationFolder = normalizePath(value.trim());
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("归档目录")
      .setDesc("确认“归档或删除”分类后，原文移动到这里。")
      .addText((text) =>
        text
          .setValue(this.plugin.settings.archiveFolder)
          .onChange(async (value) => {
            this.plugin.settings.archiveFolder = normalizePath(value.trim());
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("经验卡片目录")
      .setDesc("确认“经验卡片”分类后，新生成的经验卡片保存在这里。")
      .addText((text) =>
        text
          .setValue(this.plugin.settings.experienceCardFolder)
          .onChange(async (value) => {
            this.plugin.settings.experienceCardFolder = normalizePath(value.trim());
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("等待秒数")
      .setDesc("等待上游采集工具完成写入后再开始处理，最少 5 秒。")
      .addText((text) =>
        text
          .setValue(String(this.plugin.settings.settleSeconds))
          .onChange(async (value) => {
            const number = Number.parseInt(value, 10);
            if (Number.isFinite(number) && number >= 5 && number <= 300) {
              this.plugin.settings.settleSeconds = number;
              await this.plugin.saveSettings();
            }
          }),
      );

    new Setting(containerEl)
      .setName("正文字符上限")
      .setDesc("超长文章保留开头和结尾，控制调用成本。")
      .addText((text) =>
        text
          .setValue(String(this.plugin.settings.maxContentChars))
          .onChange(async (value) => {
            const number = Number.parseInt(value, 10);
            if (Number.isFinite(number) && number >= 4000 && number <= 100000) {
              this.plugin.settings.maxContentChars = number;
              await this.plugin.saveSettings();
            }
          }),
      );

    new Setting(containerEl)
      .setName("立即处理现有笔记")
      .setDesc("保存 API key 后，可立即处理当前收件箱里尚未初筛的文章。")
      .addButton((button) =>
        button.setButtonText("处理全部待处理笔记").onClick(async () => {
          await this.plugin.processAllPending(true);
        }),
      );
  }
}

module.exports = InboxAIProcessorPlugin;
