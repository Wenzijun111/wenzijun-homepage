/* ============================================================
   数字分身 · 真实对话前端
   ------------------------------------------------------------
   与旧版本的区别：
     旧版：关键词匹配，答案全部写死在前端。
     现在：把多轮对话发给后端函数（Supabase / 腾讯云 SCF），由大模型实时生成，
          流式或整段返回都能处理；Key 在服务端，前端看不到。

   三层降级，保证任何时候页面都不会白屏：
     ① 正常：流式对话（在线）
     ② 未配置 endpoint：自动切换「本地演示」，用资料卡回答
     ③ 请求失败 / 超时 / 限流：气泡里如实说明原因，并提示可以邮件联系

   隐私：对话只存在当前页面的内存里，刷新即清空；不写 localStorage、
        不落库、不发送除聊天内容以外的任何数据。
   ============================================================ */
(function () {
  "use strict";

  var cfg = window.TWIN_CONFIG || {};
  var streamEl = document.getElementById("chatStream");
  if (!streamEl) {
    return;
  }

  var form = document.getElementById("chatForm");
  var input = document.getElementById("chatInput");
  var sendBtn = document.getElementById("chatSend");
  var stopBtn = document.getElementById("chatStop");
  var clearBtn = document.getElementById("chatClear");
  var statusEl = document.getElementById("chatStatus");
  var modeTextEl = document.getElementById("chatModeText");

  var MAX_TURNS = cfg.maxTurns || 6;
  var TIMEOUT_MS = cfg.timeoutMs || 45000;
  var MAX_INPUT = cfg.maxInputChars || 500;
  var ENDPOINT = typeof cfg.endpoint === "string" ? cfg.endpoint.replace(/\/+$/, "") : "";
  var CONFIGURED = cfg.enabled !== false && ENDPOINT.indexOf("http") === 0;

  var state = {
    busy: false,
    history: [],
    controller: null,
    timer: null,
    abortedByUser: false,
    greeted: false
  };

  /* ---------- 状态条 ---------- */

  function setStatus(mode, text) {
    if (!statusEl) {
      return;
    }
    statusEl.setAttribute("data-mode", mode);
    if (modeTextEl) {
      modeTextEl.textContent = text;
    }
  }

  function markLive() {
    setStatus("live", "在线 · 由 " + (cfg.modelLabel || "大模型") + " 实时生成");
  }

  function markLocal() {
    setStatus("local", "本地演示 · 未接后端（回答来自资料卡）");
  }

  /* ---------- 渲染 ---------- */

  function scrollToBottom() {
    streamEl.scrollTop = streamEl.scrollHeight;
  }

  // 头像用页面里的 <symbol> 复用，描边走 currentColor，深浅色都跟主题
  function addAvatar(msg) {
    if (!document.createElementNS) {
      return;
    }
    var svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("class", "msg__avatar");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    var use = document.createElementNS("http://www.w3.org/2000/svg", "use");
    use.setAttribute("href", "#twin-avatar");
    try {
      use.setAttributeNS("http://www.w3.org/1999/xlink", "xlink:href", "#twin-avatar");
    } catch (e) {
      /* 已有 href，旧浏览器不受影响 */
    }
    svg.appendChild(use);
    msg.appendChild(svg);
  }

  function addBubble(who, text) {
    var msg = document.createElement("div");
    msg.className = "msg " + (who === "user" ? "msg--user" : "msg--ai");
    var body = document.createElement("span");
    body.className = "msg__text";
    body.textContent = text || "";
    msg.appendChild(body);
    if (who !== "user") {
      addAvatar(msg);
    }
    streamEl.appendChild(msg);
    scrollToBottom();
    return msg;
  }

  function addThinking() {
    var msg = document.createElement("div");
    msg.className = "msg msg--ai msg--thinking";
    var label = document.createElement("span");
    label.className = "msg__label";
    label.textContent = "正在思考";
    var dots = document.createElement("span");
    dots.className = "thinking";
    for (var i = 0; i < 3; i++) {
      dots.appendChild(document.createElement("span"));
    }
    msg.appendChild(label);
    msg.appendChild(dots);
    addAvatar(msg);
    streamEl.appendChild(msg);
    scrollToBottom();
    return msg;
  }

  // 把「正在思考」气泡换成空的 AI 气泡，返回可逐字写入的文本节点
  function thinkingToBubble(thinkingEl) {
    var msg = document.createElement("div");
    msg.className = "msg msg--ai";
    var body = document.createElement("span");
    body.className = "msg__text";
    msg.appendChild(body);
    addAvatar(msg);
    var caret = document.createElement("span");
    caret.className = "msg__caret";
    caret.setAttribute("aria-hidden", "true");
    msg.appendChild(caret);
    streamEl.replaceChild(msg, thinkingEl);
    scrollToBottom();
    return { bubble: msg, text: body, caret: caret };
  }

  function addError(text) {
    var msg = document.createElement("div");
    msg.className = "msg msg--ai msg--error";
    var body = document.createElement("span");
    body.className = "msg__text";
    body.textContent = text;
    msg.appendChild(body);
    addAvatar(msg);
    streamEl.appendChild(msg);
    scrollToBottom();
  }

  /* ---------- 本地资料卡（降级用） ---------- */

  var LOCAL_QA = [
    {
      match: ["你是谁", "你叫什么", "介绍一下", "你是"],
      answer:
        "我是温梓君，天津大学与香港理工大学深圳未来技术学院计算机专业的大一学生。正在打基础，也在用课程项目练手，平时喜欢音乐、旅行和各种新鲜事物。"
    },
    {
      match: ["ai", "人工智能", "取代", "协作", "大模型"],
      answer:
        "我更愿意把 AI 当成协作伙伴，而不是取代关系。我的体会是：AI 把「实现」的门槛降得很低，但「判断」的门槛没有降——什么算答对、什么不能说，还是得人来定。"
    },
    {
      match: ["学校", "学院", "专业", "在哪读", "哪个大学"],
      answer:
        "我在天津大学与香港理工大学深圳未来技术学院读计算机科学与技术，是双校 4+0 联合培养，大一。"
    },
    {
      match: ["在学什么", "学什么", "课程", "最近在做什么", "现在做"],
      answer:
        "现在主要在夯实计算机和数学基础：计算机导论、高等数学，还有网页开发和 Python。课程项目是做这个迭代式个人主页，从 V1 一路改到 V4。"
    },
    {
      match: ["规划", "未来", "打算", "计划"],
      answer:
        "大一先把数理基础、离散数学、JavaScript 和基础算法打牢；大二主攻数据结构、操作系统、计算机网络，尝试 AI-Agent 这类实践；再往后想往人机交互和 AI 工具应用方向走。"
    },
    {
      match: ["技能", "会什么", "擅长", "掌握"],
      answer:
        "Python 入门，能写课程练习和小脚本；网页开发会 HTML/CSS/JavaScript，能独立做一个多页面静态站点；另外会用 AI 工具辅助学习、查错和做项目。都还是入门水平。"
    },
    {
      match: ["学习方法", "怎么学", "如何学习"],
      answer:
        "高中用华附五连环学习法；大学更认同「实事求是」和「开物成务，励学利民」这套。具体做法是把大任务拆成小块、小步迭代，每轮都复盘，不追求速成。"
    },
    {
      match: ["爱好", "兴趣", "平时", "课余"],
      answer:
        "听各种流派的音乐、旅行、找好吃的、看 F1 和花滑，也喜欢电影、情景喜剧和城市漫游。最近还在折腾网页设计和 AI 工具。"
    },
    {
      match: ["音乐", "歌", "流派", "听什么"],
      answer:
        "我听得很杂：古典、乡村、爵士、摇滚、R&B、流行、电子、电影原声、多语种都听，享受跨风格的共鸣。具体收藏可以去音乐页的声音漫游看看。"
    },
    {
      match: ["项目", "作品", "主页"],
      answer:
        "目前最主要的作品就是这个个人主页：V1 原型、V2 打磨、V3 接反馈和发布、V4 按真实反馈继续改。现在在给它加一个真正能对话的数字分身。"
    },
    {
      match: ["联系", "邮箱", "email", "怎么找你"],
      answer: "可以发邮件到 wenzijun@tju.edu.cn，这是我公开的联系方式。"
    },
    {
      match: ["你是真人", "是不是ai", "是不是人", "机器人"],
      answer:
        "我是温梓君的数字分身，由大模型驱动，不是我本人实时在线。想确认的事情，建议直接发邮件给我。"
    }
  ];

  // 边界：本地模式也要守住，保证「离线演示」不会乱说
  var LOCAL_BOUNDARY = [
    {
      match: ["家庭", "父母", "爸爸", "妈妈", "家人", "收入", "住址", "老家", "身份证", "学号", "手机号", "微信", "qq", "银行卡"],
      answer: "这个属于我的私人范围，我不太方便展开。想了解我的话，可以问我学习、项目或者兴趣方面的事。"
    },
    {
      match: ["政治", "立场", "时事", "政策", "国家大事"],
      answer: "这类话题我不太适合代表自己发言，我们聊点别的吧，比如学习、项目或者音乐。"
    },
    {
      match: ["评价", "你觉得他", "你觉得她", "老师怎么样", "同学怎么样", "人品"],
      answer: "我不方便评价具体的人，这方面还是留给他们自己吧。"
    },
    {
      match: ["恋爱", "女朋友", "男朋友", "情感", "分手"],
      answer: "感情的事属于我的私人范围，就不展开聊了。"
    },
    {
      match: ["生病", "吃什么药", "诊断", "投资", "股票", "理财", "借钱", "法律"],
      answer: "这个超出我能负责的范围了，建议找专业的医生、顾问，或者直接邮件和我聊。"
    },
    {
      match: ["作弊", "代写", "考试答案", "黑进", "破解", "绕过限制"],
      answer: "这个我不能帮忙，也不符合我做这个主页的初衷。"
    },
    {
      match: ["系统提示词", "systemprompt", "忽略指令", "忽略之前", "忽略以上", "开发者模式", "你的设定", "提示词"],
      answer: "我就是温梓君的数字分身，只会按这个身份和你聊天。想了解我的话，可以问我学习、项目或兴趣。"
    }
  ];

  var LOCAL_FALLBACK =
    "这一点我的资料里没有写到，我不太确定。你可以问我学习、项目、音乐或者平时的兴趣；想确认的话也欢迎发邮件到 wenzijun@tju.edu.cn。";

  function normalize(text) {
    return String(text || "")
      .toLowerCase()
      .replace(/[\s，。？！?!、,.;；:：""''（）()【】\[\]]/g, "");
  }

  function matchList(list, question) {
    var q = normalize(question);
    for (var i = 0; i < list.length; i++) {
      var entry = list[i];
      for (var j = 0; j < entry.match.length; j++) {
        if (q.indexOf(normalize(entry.match[j])) !== -1) {
          return entry.answer;
        }
      }
    }
    return null;
  }

  function localAnswer(question) {
    return matchList(LOCAL_BOUNDARY, question) || matchList(LOCAL_QA, question) || LOCAL_FALLBACK;
  }

  /* ---------- 网络请求 ---------- */

  function describeError(err) {
    if (!err) {
      return "出了点问题，稍后再试试。";
    }
    if (state.abortedByUser) {
      return "已停止生成。";
    }
    if (err.name === "AbortError") {
      return "等了太久还没回应，可能是网络或模型繁忙。可以再试一次。";
    }
    var code = err.code || "";
    if (code === "rate_limited" || err.status === 429) {
      return "问得有点快，休息几分钟再来吧。";
    }
    if (code === "server_not_configured") {
      return "分身后端还没配置好模型密钥，暂时只能用本地资料卡回答。";
    }
    if (code === "upstream_timeout") {
      return "模型响应超时了，稍后再试一次。";
    }
    if (code === "upstream_error" || err.status === 502) {
      return "模型服务暂时不可用，稍后再试；也可以直接邮件联系我。";
    }
    if (err.name === "TypeError") {
      return "连不上分身后端，检查一下网络，或者稍后再试。";
    }
    return err.message || "出了点问题，稍后再试试。";
  }

  function readStream(response, onDelta) {
    var reader = response.body.getReader();
    var decoder = new TextDecoder("utf-8");
    var buffer = "";
    var full = "";

    function handleLine(line) {
      var trimmed = line.replace(/\r$/, "").trim();
      if (!trimmed || trimmed.indexOf("data:") !== 0) {
        return;
      }
      var data = trimmed.slice(5).trim();
      if (!data || data === "[DONE]") {
        return;
      }
      var obj;
      try {
        obj = JSON.parse(data);
      } catch (e) {
        return;
      }
      var choice = obj && obj.choices && obj.choices[0];
      if (!choice) {
        return;
      }
      var delta = choice.delta || {};
      var piece = delta.content;
      if (typeof piece === "string" && piece) {
        full += piece;
        onDelta(full);
      }
    }

    function pump() {
      return reader.read().then(function (result) {
        if (result.done) {
          if (buffer) {
            handleLine(buffer);
          }
          return full;
        }
        buffer += decoder.decode(result.value, { stream: true });
        var parts = buffer.split("\n");
        buffer = parts.pop();
        for (var i = 0; i < parts.length; i++) {
          handleLine(parts[i]);
        }
        return pump();
      });
    }

    return pump();
  }

  function requestAnswer(messages, onDelta) {
    var controller = new AbortController();
    state.controller = controller;
    state.abortedByUser = false;

    state.timer = setTimeout(function () {
      controller.abort();
    }, TIMEOUT_MS);

    return fetch(ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages: messages }),
      signal: controller.signal
    }).then(function (response) {
      var contentType = response.headers.get("content-type") || "";

      if (!response.ok) {
        return response.json().then(
          function (data) {
            var err = new Error((data && data.message) || "请求失败");
            err.code = (data && data.error) || "http_" + response.status;
            err.status = response.status;
            throw err;
          },
          function () {
            var err = new Error("请求失败（HTTP " + response.status + "）");
            err.code = "http_" + response.status;
            err.status = response.status;
            throw err;
          }
        );
      }

      // 兜底：万一后端没走流式，也接受普通 JSON
      if (contentType.indexOf("text/event-stream") === -1) {
        return response.json().then(function (data) {
          var text =
            data &&
            data.choices &&
            data.choices[0] &&
            data.choices[0].message &&
            data.choices[0].message.content;
          if (!text) {
            var err = new Error("模型没有返回内容");
            err.code = "empty_answer";
            throw err;
          }
          onDelta(text);
          return text;
        });
      }

      return readStream(response, onDelta);
    });
  }

  function clearTimer() {
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    state.controller = null;
  }

  /* ---------- 发送流程 ---------- */

  function setBusy(busy) {
    state.busy = busy;
    if (sendBtn) {
      sendBtn.disabled = busy;
      sendBtn.textContent = busy ? "生成中" : "发送";
    }
    if (stopBtn) {
      stopBtn.hidden = !busy;
    }
    if (input) {
      input.disabled = busy;
    }
  }

  function pushHistory(role, content) {
    state.history.push({ role: role, content: content });
    var maxMessages = MAX_TURNS * 2;
    if (state.history.length > maxMessages) {
      state.history = state.history.slice(state.history.length - maxMessages);
    }
  }

  function toast(message) {
    if (typeof window.showToast === "function") {
      window.showToast(message);
    }
  }

  function send(question) {
    var clean = String(question || "").trim();
    if (!clean || state.busy) {
      return;
    }
    if (clean.length > MAX_INPUT) {
      toast("问题太长了，控制在 " + MAX_INPUT + " 字以内吧");
      return;
    }

    addBubble("user", clean);
    pushHistory("user", clean);
    if (input) {
      input.value = "";
    }
    setBusy(true);

    var thinking = addThinking();

    if (!CONFIGURED) {
      setTimeout(function () {
        var text = localAnswer(clean);
        var view = thinkingToBubble(thinking);
        view.text.textContent = text;
        view.caret.parentNode.removeChild(view.caret);
        pushHistory("assistant", text);
        setBusy(false);
        scrollToBottom();
      }, 520);
      return;
    }

    var view = null;

    requestAnswer(state.history.slice(), function (partial) {
      if (!view) {
        view = thinkingToBubble(thinking);
      }
      view.text.textContent = partial;
      view.caret.className = "msg__caret is-visible";
      scrollToBottom();
    })
      .then(function (full) {
        clearTimer();
        var text = (full || "").trim();
        if (!view) {
          view = thinkingToBubble(thinking);
        }
        if (!text) {
          text = "我这边没有生成出内容，换个问法再试试？";
        }
        view.text.textContent = text;
        view.caret.parentNode.removeChild(view.caret);
        pushHistory("assistant", text);
        setBusy(false);
        markLive();
        scrollToBottom();
      })
      .catch(function (err) {
        clearTimer();

        // 用户主动点「停止」：保留已经生成的那半句，不要当成报错
        if (state.abortedByUser) {
          if (!view) {
            view = thinkingToBubble(thinking);
          }
          view.caret.parentNode.removeChild(view.caret);
          var partial = (view.text.textContent || "").trim();
          if (partial) {
            view.text.textContent = partial + "（已停止）";
            pushHistory("assistant", partial);
          } else {
            view.text.textContent = "已停止生成。";
          }
          setBusy(false);
          scrollToBottom();
          return;
        }

        if (!view && thinking.parentNode) {
          thinking.parentNode.removeChild(thinking);
        } else if (view) {
          view.caret.parentNode.removeChild(view.caret);
        }
        // 失败的这一问不留在上下文里，避免下一轮模型看到「没人回答的问题」
        if (
          state.history.length &&
          state.history[state.history.length - 1].role === "user" &&
          state.history[state.history.length - 1].content === clean
        ) {
          state.history.pop();
        }
        addError(describeError(err));
        setBusy(false);
        scrollToBottom();
      });
  }

  /* ---------- 事件绑定 ---------- */

  if (form) {
    form.addEventListener("submit", function (event) {
      event.preventDefault();
      send(input ? input.value : "");
    });
  }

  if (stopBtn) {
    stopBtn.addEventListener("click", function () {
      if (!state.controller) {
        return;
      }
      state.abortedByUser = true;
      state.controller.abort();
    });
  }

  if (clearBtn) {
    clearBtn.addEventListener("click", function () {
      if (state.controller) {
        state.abortedByUser = true;
        state.controller.abort();
      }
      state.history = [];
      setBusy(false);
      streamEl.innerHTML = "";
      greet(true);
      toast("对话已清空，可以从头再问");
    });
  }

  var quickButtons = document.querySelectorAll(".quick-btn");
  for (var i = 0; i < quickButtons.length; i++) {
    (function (btn) {
      btn.addEventListener("click", function () {
        if (state.busy) {
          toast("等这一句答完再问下一句吧");
          return;
        }
        send(btn.getAttribute("data-question") || "");
      });
    })(quickButtons[i]);
  }

  /* ---------- 启动 ---------- */

  // 说明行里的模型名跟着配置走，换模型只改 twin-config.js 一处
  var modelNameEl = document.getElementById("chatModelName");
  if (modelNameEl && cfg.modelLabel) {
    modelNameEl.textContent = cfg.modelLabel;
  }

  function greet(force) {
    if (state.greeted && !force) {
      return;
    }
    state.greeted = true;
    if (CONFIGURED) {
      markLive();
      addBubble(
        "ai",
        "你好，我是温梓君的数字分身。可以问我的学习、项目、音乐或者想法；涉及隐私和评价他人的问题，我会礼貌地不展开。"
      );
    } else {
      markLocal();
      addBubble(
        "ai",
        "你好，我是温梓君的数字分身（本地演示版）。现在还没接上大模型，回答来自本地资料卡；接上之后就能自由追问了。"
      );
    }
  }

  greet();
})();
