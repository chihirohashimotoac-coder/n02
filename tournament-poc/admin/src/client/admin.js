/* n02 Tournament PoC - 運営画面（クライアント側） */
(function (global) {
  'use strict';

  var MATCH_STATUS_LABEL = { scheduled: '未開始', live: '進行中', final: '確定済み', check: '要確認', pending: '対戦待ち', void: '実施なし', bye: '不戦（Bye）' };
  // 段階の種類・大会形式の定義は shared/formats.js（運営用 Apps Script と同じもの）
  var STAGE_TYPE_LABEL = global.STAGE_KIND_LABEL || { round_robin: 'ロビン', league: 'リーグ', single_elimination: 'トーナメント' };
  var FORMATS = global.TOURNAMENT_FORMATS || [];
  var RESULT_TYPE_LABEL = { walkover: '不戦勝', retired: '途中棄権', disqualified: '失格', bye: '不戦（Bye）', not_needed: '実施なし' };
  var SCHEDULE_STATUS_LABEL = { postponed: '延期（日程未定）', rescheduled: '振替' };
  var WEEKDAY_LABEL = ['日', '月', '火', '水', '木', '金', '土'];
  var EVENT_STATUS_LABEL = { draft: '準備中', running: '開催中', finished: '終了' };
  var BEST_OF_CHOICES = [1, 3, 5, 7, 9, 11, 13];
  var TABS = [
    // primary: スマートフォンで常に出すメニュー（進行・結果・選手）。それ以外は「その他」から開く。PC は左のメニューに全部を並べる
    { id: 'progress', label: '進行状況', primary: true },
    { id: 'matches', label: '試合結果', primary: true },
    { id: 'schedule', label: '次戦・予定' },
    { id: 'players', label: '選手', primary: true },
    { id: 'format', label: '形式' },
    { id: 'pairing', label: '組み合わせ' },
    { id: 'settings', label: '大会設定' },
    { id: 'output', label: '出力・印刷' },
    { id: 'history', label: '履歴' },
    // v1.0: 期制リーグの大会（と、期制リーグにできるリーグの大会）だけに出す
    { id: 'season', label: '期・昇降格', when: function (d) { return !!d.season; } },
  ];

  /* ---------- 共通 ---------- */

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (v === null || v === undefined || v === false) return;
        if (k === 'text') node.textContent = String(v);
        else if (k === 'className') node.className = v;
        else if (k === 'onClick') node.addEventListener('click', v);
        else if (k === 'onSubmit') node.addEventListener('submit', v);
        else if (k === 'onChange') node.addEventListener('change', v);
        else if (k === 'value') node.value = v;
        else if (k === 'checked') node.checked = !!v;
        else node.setAttribute(k, v === true ? '' : String(v));
      });
    }
    (children || []).forEach(function (c) {
      if (c === null || c === undefined || c === false) return;
      node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    });
    return node;
  }

  /** 同梱の qrcode-generator（グローバルの qrcode）で QR コードの行列を作る。ライブラリがなければ null */
  function qrMatrix(text) {
    var lib = typeof window !== 'undefined' ? window.qrcode : null;
    if (typeof lib !== 'function' || !text) return null;
    var qr = lib(0, 'M');
    qr.addData(text);
    qr.make();
    return { size: qr.getModuleCount(), isDark: qr.isDark };
  }

  var QR_QUIET = 4;

  function qrSvg(matrix, label) {
    var ns = 'http://www.w3.org/2000/svg';
    var size = matrix.size + QR_QUIET * 2;
    var d = '';
    for (var r = 0; r < matrix.size; r++) {
      for (var c = 0; c < matrix.size; c++) {
        if (matrix.isDark(r, c)) d += 'M' + (c + QR_QUIET) + ' ' + (r + QR_QUIET) + 'h1v1h-1z';
      }
    }
    var svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 ' + size + ' ' + size);
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', label);
    svg.setAttribute('shape-rendering', 'crispEdges');
    var bg = document.createElementNS(ns, 'rect');
    bg.setAttribute('width', String(size));
    bg.setAttribute('height', String(size));
    bg.setAttribute('fill', '#ffffff');
    var path = document.createElementNS(ns, 'path');
    path.setAttribute('d', d);
    path.setAttribute('fill', '#000000');
    svg.appendChild(bg);
    svg.appendChild(path);
    return svg;
  }

  /** 印刷・掲示用の PNG（1 モジュール 12px） */
  function qrPngBlob(matrix, done) {
    var scale = 12;
    var size = (matrix.size + QR_QUIET * 2) * scale;
    var canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    var g = canvas.getContext('2d');
    g.fillStyle = '#ffffff';
    g.fillRect(0, 0, size, size);
    g.fillStyle = '#000000';
    for (var r = 0; r < matrix.size; r++) {
      for (var c = 0; c < matrix.size; c++) {
        if (matrix.isDark(r, c)) g.fillRect((c + QR_QUIET) * scale, (r + QR_QUIET) * scale, scale, scale);
      }
    }
    canvas.toBlob(done, 'image/png');
  }

  function newRequestId() {
    var bytes = new Uint8Array(16);
    (global.crypto || global.msCrypto).getRandomValues(bytes);
    return Array.prototype.map
      .call(bytes, function (b) {
        return ('0' + b.toString(16)).slice(-2);
      })
      .join('');
  }

  function formatDateTime(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '—';
    return d.toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  }

  function legsToWin(bestOf) {
    return Math.floor(bestOf / 2) + 1;
  }

  /** サーバーと同じ規則のクライアント側事前チェック（最終判定はサーバー） */
  function checkResult(status, p1, p2, bestOf, unit) {
    // セット制ではセット数を同じ規則で確かめる（サーバーと同じ）
    var sets = unit === 'セット';
    var count = sets ? 'セット数' : 'Leg 数';
    var u = sets ? ' セット' : ' Leg ';
    var need = legsToWin(bestOf);
    if (!/^\d+$/.test(String(p1)) || !/^\d+$/.test(String(p2))) return '取得' + (sets ? '' : ' ') + count + 'は 0 以上の整数で入力してください';
    p1 = Number(p1);
    p2 = Number(p2);
    if (p1 > need || p2 > need) return 'Best of ' + bestOf + ' では取得' + (sets ? '' : ' ') + count + 'は最大 ' + need + ' です';
    if (status === 'scheduled' && (p1 || p2)) return '未開始にする場合は ' + count + 'を 0 にしてください';
    if (status === 'live' && (p1 >= need || p2 >= need)) return 'どちらかが ' + need + u + 'に達しています。「確定」を押してください';
    if (status === 'final') {
      if (p1 === need && p2 === need) return '両者が ' + need + u + 'になっています';
      if (p1 !== need && p2 !== need) return '確定するには、どちらかがちょうど ' + need + u + '必要です';
    }
    return '';
  }

  /** 固定 Leg 数（引き分けあり）の事前チェック（最終判定はサーバー） */
  function checkFixed(status, p1, p2, legs) {
    if (!/^\d+$/.test(String(p1)) || !/^\d+$/.test(String(p2))) return '取得 Leg 数は 0 以上の整数で入力してください';
    var sum = Number(p1) + Number(p2);
    if (status === 'scheduled' && sum) return '未開始にする場合は Leg 数を 0 にしてください';
    if (status === 'live' && sum >= legs) return '合計が ' + legs + ' Leg に達しています。「確定」を押してください';
    if (status === 'final' && sum !== legs) return '確定するには、合計がちょうど ' + legs + ' Leg 必要です（固定 ' + legs + ' Legs）';
    return '';
  }

  /** セット制の取得 Leg 数（合計・任意）がセット数と合うか（サーバーの evaluateMatchInput_ と同じ規則。両方空欄なら確かめない） */
  function checkSetLegs(status, s1, s2, l1, l2, setBestOf) {
    if (l1 === '' && l2 === '') return '';
    // 片方だけの入力はサーバーが拒む（両方入力するか、両方空欄。Codex 監査 B-22）
    if (l1 === '' || l2 === '') return '取得 Leg 数は両方入力するか、両方空欄にしてください';
    if (!/^\d+$/.test(String(l1)) || !/^\d+$/.test(String(l2))) return '取得 Leg 数は 0 以上の整数で入力してください';
    s1 = Number(s1);
    s2 = Number(s2);
    l1 = Number(l1);
    l2 = Number(l2);
    if (status === 'scheduled') return l1 === 0 && l2 === 0 ? '' : '未開始の試合に Leg 数が入力されています';
    var need = legsToWin(setBestOf);
    var extra = status === 'live' ? need - 1 : 0; // 進行中のセットで取った Leg
    var fits = function (legs, won, lost) {
      return legs >= won * need && legs <= won * need + lost * (need - 1) + extra;
    };
    return fits(l1, s1, s2) && fits(l2, s2, s1) ? '' : '取得 Leg 数がセット数と合いません（各セットは先に ' + need + ' Leg）';
  }

  /**
   * 対戦形式の入力欄（Leg 制 / セット制、Best of、1 セットの Best of、暫定ルール）。
   * 戻り値 { node, value(), raw(), setFixedAllowed(ok), valid() }。value() はサーバーの rule 入力形式
   * opts.noFixed: 固定 Leg 数を選択肢に出さない（勝ち抜き戦の段階）
   * opts.detailed: 暫定ルールの欄を「詳細設定」に入れる（作成欄）
   */
  function ruleInputs(prefix, initial, opts) {
    var noFixed = opts && opts.noFixed;
    var fixedOption = noFixed && initial.format !== 'fixed' ? null : el('option', { value: 'fixed', text: '固定 Leg 数（N Legs をすべて投げる・引き分けあり）', selected: initial.format === 'fixed' ? true : null });
    var format = el('select', { className: 'input', id: prefix + '-format', 'aria-describedby': prefix + '-format-error' }, [
      el('option', { value: 'legs', text: 'Leg 制（Best of N Legs）', selected: initial.format === 'legs' || !initial.format ? true : null }),
      el('option', { value: 'sets', text: 'セット制（Best of N セット）', selected: initial.format === 'sets' ? true : null }),
      fixedOption,
    ]);
    var bestOf = el('select', { className: 'input', id: prefix + '-bestof' });
    var setBestOf = el('select', { className: 'input', id: prefix + '-setbestof' }, BEST_OF_CHOICES.map(function (n) {
      return el('option', { value: String(n), text: '各セット Best of ' + n + ' Legs（先に ' + legsToWin(n) + ' Leg）', selected: n === Number(initial.setBestOf) ? true : null });
    }));
    var provisional = el('input', { type: 'checkbox', id: prefix + '-provisional', checked: initial.provisional !== false });
    var setField = el('label', { className: 'field', for: prefix + '-setbestof' }, [el('span', { className: 'field__label', text: '1 セットの長さ' }), setBestOf]);
    var fixedNote = el('p', { className: 'muted small', text: '固定 Leg 数は引き分けがありうる方式です（リーグ・ロビン・スイス式向け）。勝ち抜き戦の段階では使えません。' });
    var fixedError = el('p', { className: 'error small', id: prefix + '-format-error', role: 'alert', hidden: true });
    var fixedAllowed = !noFixed;
    var drawBestOf = function () {
      var unit = format.value === 'sets' ? 'セット' : 'Legs';
      var current = Number(bestOf.value) || Number(initial.bestOf);
      bestOf.textContent = '';
      if (format.value === 'fixed') {
        for (var n = 1; n <= 21; n++) bestOf.appendChild(el('option', { value: String(n), text: '固定 ' + n + ' Legs' + (n % 2 === 0 ? '（' + n / 2 + '-' + n / 2 + ' は引き分け）' : ''), selected: n === current ? true : null }));
      } else {
        BEST_OF_CHOICES.forEach(function (n) {
          bestOf.appendChild(el('option', { value: String(n), text: 'Best of ' + n + ' ' + unit + '（先に ' + legsToWin(n) + (format.value === 'sets' ? ' セット' : ' Leg') + '）', selected: n === current ? true : null }));
        });
        if (!bestOf.value) bestOf.value = '5';
      }
      setField.hidden = format.value !== 'sets';
      setBestOf.disabled = format.value !== 'sets';
      fixedNote.hidden = format.value !== 'fixed';
      checkFixedAllowed();
    };
    /** 固定 Leg 数を選べない形式で選ばれたままなら、送信を止めて選び直してもらう（勝手に別の方式へ変えない） */
    var checkFixedAllowed = function () {
      var bad = format.value === 'fixed' && !fixedAllowed;
      if (fixedOption) fixedOption.disabled = !fixedAllowed;
      fixedError.hidden = !bad;
      fixedError.textContent = bad ? 'この形式（勝ち抜き戦を含む）では固定 Leg 数は使えません。Leg 制またはセット制を選び直してください。' : '';
      if (typeof format.setCustomValidity === 'function') format.setCustomValidity(bad ? '固定 Leg 数は使えません。Leg 制またはセット制を選んでください。' : '');
    };
    format.addEventListener('change', drawBestOf);
    drawBestOf();
    var provisionalLabel = el('label', { className: 'check' }, [provisional, ' 暫定ルールとして扱う（確定した大会ルールではない）']);
    var node = el('div', { className: 'stack stack--tight' }, [
      el('label', { className: 'field', for: prefix + '-format' }, [el('span', { className: 'field__label', text: '対戦形式' }), format]),
      fixedError,
      el('label', { className: 'field', for: prefix + '-bestof' }, [el('span', { className: 'field__label', text: '試合の長さ' }), bestOf]),
      setField,
      fixedNote,
      opts && opts.detailed ? el('details', { className: 'details', id: prefix + '-rule-details', open: initial.provisional === false ? true : null }, [el('summary', { text: '詳細設定' }), provisionalLabel]) : provisionalLabel,
    ]);
    return {
      node: node,
      value: function () {
        return { format: format.value, bestOf: Number(bestOf.value), setBestOf: format.value === 'sets' ? Number(setBestOf.value) : undefined, provisional: provisional.checked };
      },
      /** 下書き用: 見えていない欄（1 セットの長さ）も含めた今の入力値 */
      raw: function () {
        return { format: format.value, bestOf: Number(bestOf.value), setBestOf: Number(setBestOf.value), provisional: provisional.checked };
      },
      setFixedAllowed: function (ok) {
        fixedAllowed = !!ok && !noFixed;
        checkFixedAllowed();
      },
      valid: function () {
        return !(format.value === 'fixed' && !fixedAllowed);
      },
      focus: function () {
        format.focus();
      },
    };
  }

  /** ruleInputs の raw() の値を、サーバーへ送る rule の形にする */
  function ruleValue(raw) {
    return { format: raw.format, bestOf: Number(raw.bestOf), setBestOf: raw.format === 'sets' ? Number(raw.setBestOf) : undefined, provisional: !!raw.provisional };
  }

  /* ---------- サーバー呼び出し ---------- */

  /**
   * 通信の期限（ミリ秒。監査 PR-05）。応答がなければ待ち続けずに止める。admin/config.js の timeouts で変えられる。
   * 書き込みは、期限内に応答がなくても Apps Script 側では保存されていることがある（「確認できない」として扱う）
   */
  var DEFAULT_TIMEOUTS = { query: 45000, mutate: 45000, long: 120000 };
  // 大きな本文・処理の重い操作（復元・次期の作成）は長めに待つ
  var LONG_ACTIONS = { restoreEvent: true, confirmNextSeason: true, importPlayers: true };
  // 1 回目の結果が分からないまま送り直したときに、これらの応答が来たら「1 回目で保存済み」の可能性が高い（確認不能として扱う）
  // BLOCKED: 画面が送る前に止めた（試合結果の保存待ちがある）。前の送信の結果が分からないときは「確認できない」のまま（同じ requestId）
  var RESULT_SAVES = { saveMatchResult: true, saveMatchResults: true };
  // 応答が届かなかった後の送り直しでログインが切れた: 前の送信が実行されたかは分からない（Codex 監査 B-13）
  var AFTER_UNKNOWN_AUTH = { AUTH_INVALID: true, AUTH_REQUIRED: true, AUTH_EXPIRED: true, AUTH_NOT_CONFIGURED: true };
  var AFTER_UNKNOWN_SUSPECT = { CONFLICT: true, ALREADY_FINAL: true, LOCKED: true, PARTIAL_WRITE: true, BUSY: true, BLOCKED: true };

  function resolveTimeouts(config) {
    var t = (config && config.timeouts) || {};
    var pick = function (v, d) {
      return typeof v === 'number' && v >= 1000 ? v : d;
    };
    return { query: pick(t.query, DEFAULT_TIMEOUTS.query), mutate: pick(t.mutate, DEFAULT_TIMEOUTS.mutate), long: pick(t.long, DEFAULT_TIMEOUTS.long) };
  }

  /**
   * options.timeouts: { query, mutate, long }、options.wait(ms) → Promise（試験用）
   * 書き込みの結果は 3 つに分ける: 保存済み（resolve）・保存されなかった（reject。サーバーが理由を返した）・
   * 確認できない（reject、code = UNCONFIRMED。通信が切れた・応答がなかった。resend() で同じ操作として送り直せる）
   */
  function createApi(runner, options) {
    var opts = options || {};
    var timeouts = opts.timeouts || DEFAULT_TIMEOUTS;
    var wait =
      opts.wait ||
      function (ms) {
        return new Promise(function (r) {
          setTimeout(r, ms);
        });
      };
    function callOnce(request) {
      return new Promise(function (resolve, reject) {
        runner(
          request,
          function (res) {
            if (res && res.ok) resolve(res.data);
            else reject((res && res.error) || { code: 'UNKNOWN', message: '不明な応答です。' });
          },
          function (err) {
            if (err && err.timeout) reject({ code: 'TIMEOUT', message: Math.round((request.timeoutMs || 0) / 1000) + ' 秒待っても応答がありませんでした。' });
            else reject({ code: 'NETWORK', message: '通信に失敗しました。' + (err && err.message ? '（' + err.message + '）' : '') });
          }
        );
      });
    }
    function unconfirmed(cause, send, request) {
      return {
        request: request, // 送った要求（requestId・内容）。結果の分からない試合結果の保存を、同じ requestId で確かめるため
        code: 'UNCONFIRMED',
        message: '保存できたか確認できませんでした（理由: ' + String((cause && cause.message) || '通信が切れました').replace(/。\s*/g, ' ').replace(/（/g, ' ').replace(/）/g, '').replace(/\s+/g, ' ').trim() + '）。入力した内容は残しています。最新の状態を読み込んで確認してください。',
        cause: cause,
        resend: send,
      };
    }
    /**
     * 同じ requestId で送る。BUSY（サーバーが実行しなかった）は 2 回まで待って送り直す。
     * 通信エラー・期限切れ（実行されたか分からない）は 1 回だけ同じ requestId で送り直す（サーバーは requestId と
     * 作ったレコードの印で二重実行を防ぐ）。それでも分からなければ UNCONFIRMED
     */
    function send(request, uncertain) {
      var busyLeft = 2;
      var unknownLeft = uncertain ? 0 : 1;
      var attempt = function (unsure) {
        return callOnce(request).then(
          function (data) {
            if (unsure && data && typeof data === 'object') data.recovered = true;
            return data;
          },
          function (err) {
            var code = err && err.code;
            if (code === 'BUSY' && busyLeft > 0) {
              busyLeft--;
              return wait(1500).then(function () {
                return attempt(unsure);
              });
            }
            if ((code === 'NETWORK' || code === 'TIMEOUT') && unknownLeft > 0) {
              unknownLeft--;
              return wait(1500).then(function () {
                return attempt(true);
              });
            }
            // 試合結果の保存の INTERNAL は、書き込んだ後の失敗（まとめて確定の途中など）のこともある: 結果が分からないものとして扱う（Codex 監査 B-12）
            if (code === 'NETWORK' || code === 'TIMEOUT' || code === 'PARTIAL_WRITE' || (code === 'INTERNAL' && RESULT_SAVES[request.action]) || (unsure && (AFTER_UNKNOWN_SUSPECT[code] || AFTER_UNKNOWN_AUTH[code] || code === 'ACTOR_CHANGED'))) {
              throw unconfirmed(
                err,
                function () {
                  return send(request, true);
                },
                request
              );
            }
            throw err;
          }
        );
      };
      return attempt(!!uncertain);
    }
    function prepare(action, payload, requestId) {
      return { action: action, payload: payload || {}, requestId: requestId || newRequestId(), timeoutMs: LONG_ACTIONS[action] ? timeouts.long : timeouts.mutate };
    }
    return {
      query: function (action, payload) {
        return callOnce({ action: action, payload: payload || {}, timeoutMs: timeouts.query });
      },
      /**
       * 書き込みの要求を作る（送らない）。requestId を渡すと、前に送った要求と同じ操作として組み立てる
       * （結果が分からないまま再読み込みした後の確認用。新しい requestId を発行しない）
       */
      prepare: prepare,
      /** prepare した要求を送る。uncertain = true は「前に送ったが結果が分からない」要求の送り直し */
      send: function (request, uncertain) {
        return send(request, !!uncertain);
      },
      /** 書き込み。結果は上の 3 つのどれか。保存済みのとき data.recovered = true なら、送り直しで確かめられたもの */
      mutate: function (action, payload) {
        return send(prepare(action, payload), false);
      },
    };
  }

  /* ---------- 画面の URL（#e=…）と通信 ---------- */

  var EVENT_ID_PATTERN = /^EVT-[A-Z0-9]{4,32}$/;
  var ENDPOINT_PATTERN = /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/;
  var GOOGLE_CLIENT_ID_PATTERN = /^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/;

  /**
   * URL の # 以降を読む。秘密の情報は入れない（大会の ID だけ）。
   *   #e=EVT-…  … その大会の運営画面（作った本人の Google ログイン、または管理パスワード）
   *   #admin    … 管理者
   *   なし      … 主催者のホーム（Google でログインして、自分の大会の一覧・新しい大会の作成）
   *   #new      … 大会の作成画面（ポータル「トーナメント・リーグ」の作成ボタンから。ログイン後に開く）
   *   #new-season / #restore / #sample … 期制リーグの作成・ファイルからの復元・検証用サンプル（ホームの「その他の作成」から）
   * v0.4 までの運営用 URL（#e=…&k=…）の鍵の部分は使わない。
   */
  function parseHash(hash) {
    var h = String(hash || '').replace(/^#/, '');
    if (h === 'admin') return { mode: 'admin' };
    if (h === 'new') return { mode: 'home', create: true, view: 'new' };
    if (h === 'new-season') return { mode: 'home', view: 'season' };
    if (h === 'restore') return { mode: 'home', view: 'restore' };
    if (h === 'sample') return { mode: 'home', view: 'sample' };
    var out = {};
    h.split('&').forEach(function (pair) {
      var i = pair.indexOf('=');
      if (i > 0) {
        try {
          out[pair.slice(0, i)] = decodeURIComponent(pair.slice(i + 1));
        } catch (e) {
          out[pair.slice(0, i)] = '';
        }
      }
    });
    if (EVENT_ID_PATTERN.test(out.e || '')) return { mode: 'event', eventId: out.e, legacyKey: !!out.k };
    if (out.e || out.k) return { mode: 'invalid' };
    return { mode: 'home' };
  }

  /** 大会の運営画面の URL（スタッフに共有する。秘密の情報は含まない） */
  function eventUrl(loc, eventId) {
    return loc.origin + loc.pathname + '#e=' + encodeURIComponent(eventId);
  }

  /** ID トークン（JWT）の中身を読む（画面の表示用。正しさの確認はサーバーが行う） */
  function decodeJwtPayload(token) {
    try {
      var part = String(token).split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
      while (part.length % 4) part += '=';
      return JSON.parse(decodeURIComponent(escape(atob(part))));
    } catch (e) {
      return null;
    }
  }

  /**
   * GitHub Pages から運営用 Web アプリ（doPost）へ JSON を送る。Cookie は送らない。
   * request.timeoutMs を過ぎても応答がなければ打ち切って fail({ timeout: true }) を呼ぶ（監査 PR-05）。ok / fail はどちらか 1 回だけ
   */
  function createFetchRunner(win, endpoint, getAuth) {
    return function (request, ok, fail) {
      var body = { action: request.action, payload: request.payload, requestId: request.requestId, auth: getAuth() };
      // 試合結果の保存: 手元の表示の版（viewToken）を送ると、サーバーは変わった試合だけを返す（detailDelta）
      if (request.respond) body.respond = request.respond;
      // 結果の分からない保存待ちの取り消し: 同じ requestId の要求を、まだなら実行させない（サーバーが答える: cancelled / executed）
      if (request.cancel) body.cancel = true;
      var settled = false;
      var ctrl = typeof win.AbortController === 'function' ? new win.AbortController() : null;
      var timer = null;
      var done = function (fn, value) {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        fn(value);
      };
      if (request.timeoutMs) {
        timer = setTimeout(function () {
          done(fail, { timeout: true });
          if (ctrl) ctrl.abort();
        }, request.timeoutMs);
      }
      win
        .fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain;charset=utf-8' },
          body: JSON.stringify(body),
          credentials: 'omit',
          cache: 'no-store',
          redirect: 'follow',
          signal: ctrl ? ctrl.signal : undefined,
        })
        .then(function (r) {
          if (!r.ok) throw new Error('HTTP ' + r.status);
          return r.json();
        })
        .then(
          function (data) {
            done(ok, data);
          },
          function (err) {
            done(fail, err);
          }
        );
    };
  }

  /* ---------- アプリ ---------- */

  function startApp(doc, win, config) {
    var root = doc.getElementById('app');
    var toastBox = doc.getElementById('toast');
    var state = {
      route: parseHash(win.location.hash),
      adminKey: '',
      google: null, // Google でログインしたセッション { session, email, expiresAt }
      staff: {}, // 管理パスワードでログインしたセッション { eventId: { session, expiresAt } }
      lostInput: {}, // { 試合 ID（試合の外の欄は '@'）: [{ actor, eventId, name, value }] } 別のタブの保存などの描き直しで戻せなかった入力
      inputReview: {}, // { 試合 ID: true } 別の画面で試合が変わった後も残した、予定・延期・特殊な結果の入力（確かめるまで保存させない）
      boot: null,
      eventId: '',
      detail: null,
      noAccess: false, // ログインしているが、この大会を運営する権限がない
      tab: 'progress',
      busy: false,
      matchFilter: 'all',
      statusFilter: 'open',
      editing: {},
      stageId: '', // 試合結果・組み合わせタブで選んでいる段階
      entrantDraft: {}, // トーナメントの出場者・シード順の編集中の並び（段階ごと）
      drafts: {}, // 試合結果の未保存の入力 { matchId: { rev, p1, p2, l1, l2 } }。画面を描き直しても消さない
      scheduleOpen: {}, // 予定・延期の入力欄を開いている試合
      specialOpen: {}, // 不戦勝・棄権・失格の入力欄を開いている試合
      specialDraft: {}, // 保存できなかった特殊な結果を「入力し直す」で欄に戻す値 { 試合 ID: { rev, type, winner, note, l1, l2 } }
      ui: {}, // そのほかの画面の状態（開いている欄・選んでいる絞り込みなど）
    };
    var batchUi = null; // 「まとめて確定」バーの更新関数（試合結果タブの表示中のみ）

    /* ログインの記憶: 管理者の鍵はタブを閉じるまで（sessionStorage）。主催者・スタッフのセッションは
       期限（6 時間）まで、この端末のブラウザに記憶する（localStorage。大会当日に店舗の端末で開き直せるように） */
    function storageGet(kind, key) {
      try {
        return win[kind].getItem(key);
      } catch (e) {
        return null;
      }
    }
    function storageSet(kind, key, value) {
      try {
        if (value === null) win[kind].removeItem(key);
        else win[kind].setItem(key, value);
      } catch (e) {
        /* 保存できない環境では、このページを開いている間だけ有効 */
      }
    }
    function readLogin(key) {
      var v = null;
      try {
        v = JSON.parse(storageGet('localStorage', key) || 'null');
      } catch (e) {
        v = null;
      }
      return v && typeof v.session === 'string' && Date.parse(v.expiresAt) > Date.now() ? v : null;
    }
    state.adminKey = storageGet('sessionStorage', 'tpoc-admin-key') || '';
    state.google = readLogin('tpoc-google');

    function staffLogin(eventId) {
      if (!state.staff[eventId]) state.staff[eventId] = readLogin('tpoc-staff:' + eventId);
      return state.staff[eventId];
    }
    function setGoogle(login) {
      state.google = login;
      storageSet('localStorage', 'tpoc-google', login ? JSON.stringify(login) : null);
    }
    function setStaff(eventId, login) {
      state.staff[eventId] = login;
      storageSet('localStorage', 'tpoc-staff:' + eventId, login ? JSON.stringify(login) : null);
    }

    /** 送る認証: 管理者の鍵、または（この大会の管理パスワードの）セッション、または Google のセッション */
    function currentAuth() {
      if (state.route.mode === 'admin') return state.adminKey ? { adminKey: state.adminKey } : undefined;
      var staff = state.route.mode === 'event' ? staffLogin(state.route.eventId) : null;
      if (staff) return { session: staff.session };
      if (state.google) return { session: state.google.session };
      return undefined;
    }
    var timeouts = resolveTimeouts(config);
    var mainRunner = createFetchRunner(win, config.endpoint, currentAuth);
    // 書き込み（runMutation）: 自動の送り直し（混雑・通信の失敗）の 1 回ごとにも保存待ちを確かめる
    var api = createApi(function (request, ok, fail) {
      // 最初に送ったときのログイン（重複防止の印は利用者ごと）でだけ送り直す（Codex 監査 B-11）
      if (request.sentBy !== undefined && request.sentBy !== principalKey()) return ok({ ok: false, error: { code: 'ACTOR_CHANGED', message: '送ったときとログインが変わったため、送っていません。送ったときのログインに戻してください。' } });
      if (dependentBlocked(request)) return ok({ ok: false, error: { code: 'BLOCKED', message: '試合結果の保存待ちがあるため、送るのを止めました。保存が終わってから、もう一度操作してください。' } });
      return mainRunner(request, ok, fail);
    }, { timeouts: timeouts });
    // ログアウト（サーバー側での無効化）だけは、今の画面のログインを送らない（消したセッションは本文で送る）
    var plainApi = createApi(createFetchRunner(win, config.endpoint, function () {
      return undefined;
    }), { timeouts: timeouts });

    function toast(kind, text) {
      var item = el('div', { className: 'toast toast--' + kind, role: kind === 'error' ? 'alert' : 'status', text: text });
      toastBox.appendChild(item);
      setTimeout(function () {
        if (item.parentNode) item.parentNode.removeChild(item);
      }, kind === 'error' ? 8000 : 4000);
    }

    function setBusy(busy) {
      state.busy = busy;
      doc.body.classList.toggle('is-busy', busy);
      // 保存中の表示は読み上げにも伝える（設定の欄は、その欄の中にも状態を出す）
      var indicator = doc.getElementById('busy-indicator');
      if (indicator) indicator.textContent = busy ? '保存中…' : '';
      Array.prototype.forEach.call(root.querySelectorAll('[data-mut]'), function (b) {
        b.disabled = busy || b.getAttribute('data-locked') === '1';
      });
      if (!busy && queueStore) paintQueue();
    }

    var AUTH_ERRORS = { AUTH_INVALID: true, AUTH_REQUIRED: true, AUTH_EXPIRED: true, AUTH_NOT_CONFIGURED: true };

    /** ログインが切れた・無効になったとき: 使っていた記憶を消して、ログイン画面に戻す（入力途中の結果は state に残る） */
    function dropLogin() {
      if (state.route.mode === 'admin') {
        state.adminKey = '';
        storageSet('sessionStorage', 'tpoc-admin-key', null);
      } else if (state.route.mode === 'event' && staffLogin(state.route.eventId)) {
        setStaff(state.route.eventId, null);
      } else {
        setGoogle(null);
      }
    }

    function handleError(err) {
      if (err && AUTH_ERRORS[err.code]) {
        if (err.code !== 'AUTH_NOT_CONFIGURED') dropLogin();
        state.authError = err.message;
        state.boot = null;
        state.bootActor = '';
        handoff = null;
        render();
        return;
      }
      toast('error', (err && err.message) || 'エラーが発生しました。');
      if (err && (err.code === 'CONFLICT' || err.code === 'NOT_FOUND' || err.code === 'ALREADY_FINAL') && state.eventId && state.detail) {
        // 後ろで読み直す（開いている訂正の欄・入力しかけた値を消さない。Codex 監査 B-23）
        loadDetail(state.eventId, true);
      }
    }

    /** 保存はできたが閲覧ページへの反映（公開データの書き込み）だけが失敗したとき */
    function warnPublication(data) {
      if (!data || !data.publication || !data.publication.failed) return;
      toast('error', '保存しました。ただし閲覧ページへの反映に失敗しました（' + data.publication.message + '）。「公開データを再生成」でやり直せます。');
    }

    /** 今の画面（どの大会・どのモード）。応答が届いたときに、送ったときと同じ画面かを確かめる（監査 PR-05） */
    function viewKey() {
      var eventId = state.route.mode === 'event' ? state.route.eventId : state.eventId || '';
      // ホームでは、一覧・作成などのどの画面かも含める（作成を送った後に一覧へ戻ったら、遅れて届いた応答で大会の画面へ移らない）
      return state.route.mode + ':' + eventId + (eventId ? '' : ':' + homeView());
    }

    var CREATE_ACTIONS = { createEvent: true, createSampleEvent: true, duplicateEvent: true, restoreEvent: true, createSeasonLeague: true, confirmNextSeason: true };

    /** 保存済みの応答を画面に反映する。送った後に別の画面へ移っていたら、その画面は書き換えない */
    function applyMutation(action, data, okMessage, sentFrom, section) {
      // 保存できた欄（section）だけを確定する。ほかの欄の下書きは残す
      if (section) {
        sectionSaved(section);
        // 保存はできたが閲覧ページへの反映だけ失敗した: 「保存済み」と区別して、その欄に出し続ける
        if (data && data.publication && data.publication.failed) savedMarks[section.key] = 'unpublished';
      }
      var moved = viewKey() !== sentFrom;
      if (data && data.cancelled) {
        // 前に取り消した要求の送り直し（サーバーは実行していない）。保存できたと知らせない（Codex 監査 B-11・B-12）
        // サーバーの実行の記録は 10 分のキャッシュだけ: 取り消しより前に実行されていたかは言い切らない（読み直した内容で確かめる。Codex 監査 B-15）
        toast('error', (data.partial ? 'この保存は取り消し済みです（途中まで書き込まれた可能性があります）。勝ち上がり・順位などの内容を確かめてください。' : 'この保存は取り消し済みです（この送り直しは実行していません。取り消しより前に実行されていたかは、読み直した内容で確かめてください）。') + (moved ? '（前の画面の操作）' : ''));
        queueSavedEpoch++; // 送る前に始めた読み込みを使い回さない
        // 後ろで読み直す（ほかの試合の入力しかけた訂正を消さない。Codex 監査 B-16）
        if (!moved) {
          if (state.eventId) loadDetail(state.eventId, true);
          else reloadCurrent();
        }
        return null;
      }
      var message = okMessage ? (typeof okMessage === 'function' ? okMessage(data) : okMessage) : '';
      if (data && data.recovered) message = (message || '保存しました。') + '（通信が途切れたため送り直して確かめました）';
      if (moved) {
        // 前の画面の操作の結果。今の画面（別の大会など）は書き換えない
        toast('ok', (message || '保存しました。') + '（前の画面の操作）');
        warnPublication(data);
        return data;
      }
      // 大会を作ったら、その大会の運営画面へ（通信の再送で二重に作られた場合も同じ大会を開く）
      if (data && data.eventId && CREATE_ACTIONS[action]) {
        if (message && !data.duplicate) toast('ok', message);
        else if (data.duplicate) toast('ok', '前の送信で保存されていました。');
        warnPublication(data);
        // 作成の応答に大会の内容が入っていれば、そのまま運営画面に使う（一覧・大会を読み直さない）。
        // 前の送信で作成済み（duplicate）のときは内容がないので、移った先で大会を 1 回読む
        if (data.detail && !data.duplicate && state.route.mode !== 'admin') handoff = { eventId: data.eventId, detail: data.detail, actor: actorKey() };
        if (data.detail) rememberEventSummary(data.detail);
        goTo('#e=' + encodeURIComponent(data.eventId));
        return data;
      }
      if (data && data.duplicate) {
        toast('ok', '前の送信で保存されていました。最新の状態を読み込みます。');
        // 後ろの読み込みとして読む（訂正中のほかの試合の欄・入力中の下書きを消さない。保存できた応答と同じ扱い）
        if (state.eventId) return loadDetail(state.eventId, true).then(function () {
          return data;
        });
        return loadBoot().then(function () {
          return data;
        });
      }
      if (data && data.detail) {
        setDetail(data.detail);
        state.eventId = data.detail.event.id;
      }
      if (data && data.storage) {
        state.boot = data;
        state.bootActor = actorKey();
      }
      if (message) toast('ok', message);
      warnPublication(data);
      render();
      return data;
    }

    /**
     * 保存できたか確認できなかったとき（監査 PR-05）: 閉じるまで残る案内を出し、最新の状態を読み込む。
     * 入力途中の内容（state の下書き）は消さない。「同じ操作としてもう一度送る」は同じ requestId で送る
     * （サーバーが二重実行を防ぐので、前の送信で保存されていれば保存済みとして返る）
     */
    var noticeBox = null;
    var DELTA_SAVES = { saveMatchResult: true, saveMatchResults: true };
    function showUnconfirmed(action, err, okMessage, sentFrom) {
      // 閉じるまで残る案内は画面の上に出す（下の通知欄は数秒で消える知らせ用。下の入力欄やボタンと重ねない）
      if (!noticeBox) {
        noticeBox = el('div', { className: 'notice-box' });
        doc.body.appendChild(noticeBox);
      }
      var req = DELTA_SAVES[action] && err.request ? err.request : null;
      // 前の案内は消す。ただし結果の分からない別の試合結果の保存の案内は残す（その試合を確かめる手段をなくさない）
      Array.prototype.forEach.call(noticeBox.querySelectorAll('.toast--unconfirmed'), function (n) {
        var rid = n.getAttribute('data-request') || '';
        if (!rid || (req && rid === req.requestId)) n.parentNode.removeChild(n);
      });
      var box = el('div', { className: 'toast toast--error toast--unconfirmed', role: 'alert', 'data-request': req ? req.requestId : null });
      var close = function () {
        if (box.parentNode) box.parentNode.removeChild(box);
      };
      box.appendChild(el('p', { text: err.message }));
      // 試合結果の保存: 結果が分かるまで、その試合を入力させない（新しい requestId で同じ結果を送らせない）。
      // 送ったログインは最初に送ったときのもの（案内を出す時点のログインではない。Codex 監査 B-11）
      var sentBy = req && req.sentBy !== undefined ? req.sentBy : principalKey();
      if (req) {
        var p0 = req.payload || {};
        unsureSaveEvent[req.requestId] = p0.eventId || req.sentEvent || state.eventId || '';
        (p0.results || [p0]).forEach(function (r) {
          if (r && r.matchId) {
            unsureSave[r.matchId] = req.requestId;
            unsureSent[r.matchId] = r; // 止めている間に見せるのは送った内容（その後の入力ではない）
          }
        });
      }
      var settle = function (res) {
        releaseUnsureSave(req.requestId);
        close();
        if (res.executed) toast('ok', 'この保存はサーバーで実行されていました。最新の内容を読み直します。');
        else if (res.partial) toast('error', '取り消しました。保存が途中まで書き込まれた可能性があります。勝ち上がり・順位などの内容を確かめてください。');
        else toast('ok', '取り消しました（この保存はこの後も実行されません。前に実行されていたかは、読み直した内容で確かめてください）。最新の内容を読み直します。');
        // 実行済み・途中まで書いた: 問い合わせより前に始めた読み込み（保存より前の内容かもしれない）を使い回さない（Codex 監査 B-14）
        // 取り消せた（cancelled）ときも: 実行の記録が消えた後の問い合わせは、実行済みの保存にも取り消し済みと答えうる（Codex 監査 B-15）
        queueSavedEpoch++;
        // 問い合わせた画面・ログインのままなら後ろで読み直す（入力中の欄を消さない。別の大会へ移っていたら読み直さない。Codex 監査 B-13）
        if (viewKey() === sentFrom && principalKey() === sentBy && state.eventId) loadDetail(state.eventId, true);
        else renderBackground();
      };
      box.appendChild(
        el('div', { className: 'btn-row' }, [
          el('button', {
            className: 'btn btn--small',
            type: 'button',
            text: '最新の状態を読み込む',
            onClick: function () {
              // 試合結果の保存の案内は、結果が分かるまで残す（試合を止めたまま確かめる手段をなくさない）
              if (!req) close();
              reloadCurrent();
            },
          }),
          err.resend
            ? el('button', {
                className: 'btn btn--small btn--primary',
                type: 'button',
                text: '同じ操作としてもう一度送る',
                onClick: function () {
                  // 送った画面（大会）でだけ送る（その大会の保存待ちを確かめてから送るため）。案内と requestId は残す
                  if (viewKey() !== sentFrom) {
                    toast('error', 'この操作をした画面（大会）に戻ってから送ってください。');
                    return;
                  }
                  if (resendBlocked(action)) return;
                  if (req && principalKey() !== sentBy) {
                    toast('error', '送ったときのログインで送り直してください。');
                    return;
                  }
                  // 試合結果の保存の案内は、結果が分かる（保存できた・取り消し済みと分かった）まで残す。ほかの操作の案内は送るときに消す
                  var known = false;
                  runMutation(action, function () {
                    if (!req) close();
                    return err.resend().then(function (d) {
                      if (d && d.cancelled) known = true;
                      return d;
                    });
                  }, okMessage, sentFrom).then(function (data) {
                    if (req && (data || known)) {
                      releaseUnsureSave(req.requestId);
                      close();
                      renderBackground(); // 応答を待つ間に別の画面へ移っていても、その画面の入力中の欄を消さない
                    }
                  });
                },
              })
            : null,
          req
            ? el('button', {
                className: 'btn btn--small',
                type: 'button',
                text: 'サーバーで確かめて取り消す',
                onClick: function () {
                  // 送ったときのログインで（重複防止の印は利用者ごと）
                  if (principalKey() !== sentBy || !currentAuth()) {
                    toast('error', '送ったときのログインで確かめてください。');
                    return;
                  }
                  var auth = currentAuth();
                  createFetchRunner(win, config.endpoint, function () {
                    return auth;
                  })(
                    // 取り消しの問い合わせには点数を送らない（requestId だけで答えられる）
                    { action: action, payload: { eventId: (req.payload && req.payload.eventId) || '' }, requestId: req.requestId, cancel: true, timeoutMs: timeouts.mutate },
                    function (res) {
                      if (res && res.ok && res.data && (res.data.cancelled || res.data.executed)) settle(res.data);
                      else toast('error', 'サーバーで確かめられませんでした（' + ((res && res.error && res.error.message) || '不明な応答') + '）。もう一度押してください。');
                    },
                    function () {
                      toast('error', 'サーバーで確かめられませんでした（通信できません）。通信できるときに、もう一度押してください。');
                    }
                  );
                },
              })
            : null,
          // 試合結果の保存は、結果が分かるまで案内を閉じさせない（試合を止めたままになるため）
          req ? null : el('button', { className: 'btn btn--small btn--ghost', type: 'button', text: '閉じる', onClick: close }),
        ])
      );
      noticeBox.appendChild(box);
      if (viewKey() === sentFrom) reloadCurrent();
    }

    /**
     * 結果が分からなかった操作を同じ requestId で送り直す前に: 試合結果を前提にする操作は、保存待ちがあれば送らない
     * （待たない）。次期の照合は前期の保存待ちと、表示中の内容を読んだ後の保存も確かめる。止めたときは案内と requestId を残す
     */
    var RESULT_DEPENDENT = { confirmAdvancement: true, deleteEvent: true, reconcileNextSeason: true };
    function resendBlocked(action) {
      if (!RESULT_DEPENDENT[action] || !state.eventId) return false;
      if (queuePending(state.eventId)) return true;
      if (action !== 'reconcileNextSeason') return false;
      if (!state.detail || state.detail.event.id !== state.eventId) {
        // 読み込み中: 前期が分からないうちは送らない
        toast('error', '大会の内容を読み込んでいます。読み込みが終わってから、もう一度送ってください。');
        return true;
      }
      var prev = state.detail.season ? state.detail.season.prevEventId : '';
      if (prev && queuePending(prev)) return true;
      if (state.detailSavedEpoch === queueSavedEpoch) return false;
      toast('error', '試合結果が保存されたため、前期の結果との違いを読み直します。確かめてから、もう一度送ってください。');
      loadDetail(state.eventId, true);
      return true;
    }

    /**
     * 送る直前の確かめ（知らせない）: runMutation の書き込みで、その大会（次期の照合は前期も）に保存待ちがある・表示が保存より古い。
     * 1 回目は runMutation が保存待ちを待ってから送るので通る。送り直しの前に保存待ちが入ったら送らない（スイス式の次の回戦など）
     */
    var mutationGuard = null; // runMutation が送っている間 { event: 送った画面の大会 }
    function dependentBlocked(request) {
      if (!mutationGuard || !request.requestId) return false;
      var ev = (request.payload && request.payload.eventId) || mutationGuard.event;
      if (!ev) return false;
      if (queueFor(ev).length || queueHidden(ev) || unsureSaveFor(ev, request.requestId)) return true;
      if (request.action !== 'reconcileNextSeason') return false;
      if (!state.detail || state.detail.event.id !== ev) return true;
      var prev = state.detail.season ? state.detail.season.prevEventId : '';
      if (prev && (queueFor(prev).length || queueHidden(prev))) return true;
      return state.detailSavedEpoch !== queueSavedEpoch;
    }

    /** 手動の順位: 表示が試合結果の保存より前の内容（読み直しを待っている）なら送らずに読み直す（Codex 監査 B-14） */
    function manualOrderOutdated(eventId) {
      if (state.detailSavedEpoch === queueSavedEpoch) return false;
      toast('error', '試合結果が保存されたため、順位を読み直します。確かめてから、もう一度押してください。');
      loadDetail(eventId, true);
      return true;
    }

    /** 今の画面の内容を読み直す（大会を開いていれば詳細、そうでなければ一覧） */
    function reloadCurrent() {
      if (state.eventId) return loadDetail(state.eventId);
      if (state.route.mode !== 'event') return loadBoot();
      return Promise.resolve();
    }

    function runMutation(action, sendFn, okMessage, sentFrom, section) {
      if (state.busy) return Promise.resolve(null);
      // 試合結果の保存待ち（下の保存キュー）がある大会の操作: 結果を保存し終えてから送る（未保存の結果を前提にした操作をさせない）
      var qEvent = state.eventId;
      if (qEvent && queueActive(qEvent) && win.navigator && win.navigator.onLine === false) {
        // オフラインの間は保存待ちを送れない（つながるまで待たせ続けない）
        toast('error', '通信がつながっていないため、試合結果の保存待ちを送れていません。つながってから、もう一度操作してください。');
        if (section) sectionFailed(section, { message: '通信がつながってから、もう一度保存してください。' });
        return Promise.resolve(null);
      }
      if (qEvent && queueActive(qEvent)) {
        setBusy(true);
        var indicator = doc.getElementById('busy-indicator');
        if (indicator) indicator.textContent = '試合結果の保存を待っています…';
        return queueIdle(qEvent).then(function (why) {
          setBusy(false);
          if (why === 'problem') {
            toast('error', '保存できていない試合結果があるため、操作を送っていません。「試合結果」タブで確認してから、もう一度操作してください。');
            if (section) sectionFailed(section, { message: '保存できていない試合結果を確認してから保存してください。' });
            return null;
          }
          // 待っている間に別の画面・大会へ移った: 送らない（その大会の保存できていない結果を確かめずに送らない）
          if (state.eventId !== qEvent || viewKey() !== sentFrom) {
            toast('error', '試合結果の保存を待っている間に画面を移ったため、操作を送っていません。もう一度操作してください。');
            if (section) sectionFailed(section, { message: 'もう一度保存してください。' });
            return null;
          }
          return runMutation(action, sendFn, okMessage, sentFrom, section);
        });
      }
      var problems = qEvent ? queueProblems(qEvent) : 0;
      if (problems) {
        toast('error', '保存できていない試合結果が ' + problems + ' 件あります。「試合結果」タブで確認してから、もう一度操作してください。');
        if (section) sectionFailed(section, { message: '保存できていない試合結果を確認してから保存してください。' });
        return Promise.resolve(null);
      }
      setBusy(true);
      mutationEpoch++;
      mutationInFlight = true;
      mutationGuard = { event: qEvent };
      return sendFn()
        .then(
          // 応答が届いた時点で進める（この後の読み直し（競合の後など）は、保存より後の読み込みとして扱う）
          function (data) {
            mutationEpoch++;
            return data;
          },
          function (err) {
            mutationEpoch++;
            throw err;
          }
        )
        .then(
          function (data) {
            return applyMutation(action, data, okMessage, sentFrom, section);
          },
          function (err) {
            if (err && err.code === 'UNCONFIRMED') {
              // 欄ごとに保存する設定（S1）: 案内はその欄に出し続ける。送った内容と requestId は残す
              if (section) sectionUnconfirmed(section, err, sentFrom);
              else showUnconfirmed(action, err, okMessage, sentFrom);
              // ログインが切れていた: 案内（requestId）は残したまま、ログインし直してもらう
              if (err.cause && AUTH_ERRORS[err.cause.code]) handleError(err.cause);
              return null;
            }
            if (section) sectionFailed(section, err);
            // 前の画面の操作の失敗は、今の画面を読み直さずに知らせるだけ
            if (viewKey() !== sentFrom && !(err && AUTH_ERRORS[err.code])) {
              toast('error', ((err && err.message) || 'エラーが発生しました。') + '（前の画面の操作）');
              return null;
            }
            return handleError(err);
          }
        )
        .then(function (data) {
          setBusy(false);
          mutationInFlight = false;
          mutationGuard = null;
          pumpQueue();
          // 保存の前に始めた読み込みは使わない（loadDetail）。「更新中…」の表示だけ戻す
          if (state.detailRefreshing && !detailFlight) state.detailRefreshing = false;
          var fetchNote = doc.getElementById('detail-at');
          if (fetchNote && !state.detailRefreshing && fetchNote.textContent === '更新中…') fetchNote.textContent = '取得 ' + formatDateTime(new Date(state.detailAt || Date.now()).toISOString());
          if (section) paintSections();
          return data;
        });
    }

    /**
     * 書き込み操作の共通処理。実行中は他の書き込みボタンを押せなくする。
     * 結果: 保存済み → data / 保存されなかった・確認できない → null（入力途中の内容は呼び出し側で消さないこと）
     */
    function mutate(action, payload, okMessage) {
      var sentFrom = viewKey();
      var request = api.prepare(action, payload);
      return runMutation(action, function () {
        // 最初に送るときのログインを要求に結び付ける（結果が分からないときの送り直し・取り消しはこのログインでだけ行う）
        request.sentBy = principalKey();
        request.sentEvent = state.eventId || ''; // 保存した大会（応答までに別の大会へ移っても、止めるのはこの大会）
        return api.send(request, false);
      }, okMessage, sentFrom);
    }

    /* ---------- 試合結果の保存キュー ----------
       試合結果（saveMatchResult）は、押したらすぐ画面に「保存待ち」として出し、通信は後ろで 1 件ずつ送る。
       - 送る前に端末（localStorage）へ書く。書けなければ従来どおり待って保存する（キューを使わない）
       - キューには 操作する人（queueActor。Google はサーバーが sub から作る owner）・大会・送る内容・requestId を入れる。パスワード・管理者の鍵・セッションは入れない
       - まとめて確定（saveMatchResults）は入れない（従来どおり 1 回の要求で応答を待つ。1 件でも成り立たなければ何も保存しない）
       - 保存済みと分かるまで消さない。結果が分からないときは同じ requestId で送り直して確かめる
       - 1 試合に保存待ちは 1 件だけ。保存待ちがある試合は、保存できる（または利用者が取り消す）まで入力させない
         （前の保存待ちの後に続けて入れない。送る版はいつもサーバーの版）
       - 送るのは開いている大会の分だけ。別の画面へ移ると端末に残して待ち、その大会を開いたときに送る
       - サーバーの確定値（state.detail）とは分けて持ち、画面では「保存待ち」の印を付けて重ねて表示する（順位表などには入れない）
       - 複数のタブ: 送るのは同時に 1 つのタブだけ（Web Locks。使えないブラウザでは各タブが送り、サーバーが requestId で二重実行を防ぐ） */

    var QUEUE_PREFIX = 'tpoc-q:';
    var QUEUE_STATE_LABEL = { queued: '保存待ち', sending: '保存中', retry: '再試行待ち', failed: '保存失敗', conflict: '競合', unconfirmed: '保存結果未確認' };
    var QUEUE_ACTIVE = { queued: true, sending: true, retry: true, unconfirmed: true };
    // 送り先（運営用 Web アプリの URL。秘密ではない）。同じオリジンの別の配置（シートの複製など）の保存待ちは読まない・送らない。
    // ep のない保存待ちは、この印を足す前の開発中の版だけが書いた（公開した版は保存待ちを書いていない）ので、この配置の分として扱う
    var QUEUE_EP = String(config.endpoint || '');
    function queueHere(e) {
      return !e.ep || e.ep === QUEUE_EP;
    }
    // queueStore: 端末に残っている保存待ちを読める（表示・送信・確かめはこれだけで行う。従来の方式に戻しても、残っている分は送り終える）
    // queueOn: 新しい結果を保存待ちに入れる（optimisticResults: false・端末に書けないときは従来の方式）
    var queueStore = (function () {
      try {
        return typeof win.localStorage.length === 'number';
      } catch (e) {
        return false;
      }
    })();
    var queueOn = queueStore && config.optimisticResults !== false && (function () {
      try {
        win.localStorage.setItem('tpoc-q-test', '1');
        win.localStorage.removeItem('tpoc-q-test');
        return true;
      } catch (e) {
        return false;
      }
    })();
    // 送るたびに（自動の送り直しも）今の画面の人を確かめる。入力した人でなくなっていたら送らない（同じ requestId のまま待つ）
    var queueSending = null;
    var queueRunner = createFetchRunner(win, config.endpoint, function () {
      return queueSending ? authFor(queueSending) : null;
    });
    var queueApi = createApi(function (request, ok, fail) {
      if (!queueSending || !authFor(queueSending)) return ok({ ok: false, error: { code: 'ACTOR_CHANGED', message: 'ログインが変わったため、送るのを止めました。入力した人でログインすると再開します。' } });
      // 自動の送り直し（混雑・通信の失敗）の前にも、その大会を開いているかを確かめる（開いている大会の分だけ送る）
      if (queueSending.eventId !== state.eventId) return ok({ ok: false, error: { code: 'ACTOR_CHANGED', message: 'この大会を開くと、続きを送ります。' } });
      // 別のタブで取り消された（または保存済みで外された）: 自動の送り直しでも送らない
      if (!queueStillThere(queueSending)) return ok({ ok: false, error: { code: 'DISCARDED', message: 'この保存待ちは取り消されました。' } });
      var sending = queueSending;
      return queueRunner(request, ok, function (err) {
        // 通信の失敗・期限切れ: サーバーが実行したか分からない。自動の送り直しの前に端末に残す（後の応答が何でも入力し直させない）
        if (!sending.unsure && queueStillThere(sending)) {
          sending.unsure = true;
          queueSave(sending);
        }
        fail(err);
      });
    }, { timeouts: timeouts });
    var pumping = false;
    var mutationInFlight = false;
    var queueTimer = null;
    var queueWaiters = [];
    // 大会ごとに、保存待ちが判断待ちになった・保存できずに外された（取り消し・入力し直し）回数（このタブ・別のタブ）。
    // 保存待ちを待っていた操作は、待つ間にこれが増えたら送らない（別のタブで直されて端末が空になっていても。Codex 監査 B-18）
    var queueTrouble = {};
    function noteQueueTrouble(e) {
      if (e && e.eventId) queueTrouble[e.eventId] = (queueTrouble[e.eventId] || 0) + 1;
    }
    var queueLock = win.navigator && win.navigator.locks && typeof win.navigator.locks.request === 'function' ? win.navigator.locks : null;

    function queueRead(key) {
      try {
        var v = JSON.parse(win.localStorage.getItem(key) || 'null');
        return v && v.v === 1 ? v : null;
      } catch (e) {
        return null;
      }
    }

    /** 端末に書く。書けなかったら false（呼び出し側で利用者に知らせる） */
    function queueWrite(key, value) {
      try {
        if (value === null) win.localStorage.removeItem(key);
        else win.localStorage.setItem(key, JSON.stringify(value));
        return true;
      } catch (e) {
        return false;
      }
    }

    function queueAll() {
      var out = [];
      try {
        for (var i = 0; i < win.localStorage.length; i++) {
          var k = win.localStorage.key(i);
          if (k && k.indexOf(QUEUE_PREFIX) === 0) {
            var e = queueRead(k);
            // 取り消しの印（外す直前の印）が残った分は保存待ちとして数えない（外す前にタブが閉じた・外せなかった。Codex 監査 B-20）
            if (e && e.id && e.payload && e.matchId && queueHere(e) && e.state !== 'discarded') out.push(e);
          }
        }
      } catch (err) {
        return [];
      }
      return out.sort(function (a, b) {
        return a.seq - b.seq || (a.id < b.id ? -1 : 1);
      });
    }

    function queueSave(e) {
      e.updatedAt = Date.now();
      return queueWrite(QUEUE_PREFIX + e.id, e);
    }

    /**
     * 端末に状態を書けない（保存領域がいっぱい）: このページではその保存待ちを止める（送り直しの回数・待ち時間を
     * 残せないまま送り続けない）。端末の内容（ID・送る内容）はそのまま。読み込み直すと続きから確かめる
     */
    var queueStalled = {};
    function queueStall(e) {
      if (!queueStalled[e.id]) toast('error', 'この端末の保存領域がいっぱいのため、試合結果の保存待ちを進められません。ほかのタブ・サイトのデータを減らしてから、ページを読み込み直してください。');
      queueStalled[e.id] = true;
      paintQueue();
    }

    function queueRemove(e) {
      queueWrite(QUEUE_PREFIX + e.id, null);
    }

    /** 端末にまだある（別のタブで取り消されていない・保存済みで外されていない） */
    function queueStillThere(e) {
      var s = queueRead(QUEUE_PREFIX + e.id);
      return !!s && s.state !== 'discarded';
    }

    /**
     * 保存待ちの持ち主の印。Google はサーバーが返す owner（sub から作る、アカウントごとに不変の値。メールアドレスは
     * 使い回されうるので使わない）。owner が分からない古いログインでは保存待ちを使わない（従来の方式。起動時の
     * bootstrap で受け取る）。ログインの秘密（セッション・鍵）は入れない
     */
    function queueActor() {
      var k = actorKey();
      // 管理パスワード: パスワードを変えるとサーバーの印（owner）が変わる。前のパスワードで残した保存待ちを新しいログインで送らない（Codex 監査 B-8）
      if (k.indexOf('staff:') === 0) {
        var s = staffLogin(state.route.eventId);
        return s && typeof s.owner === 'string' && /^[0-9a-f]{32}$/.test(s.owner) ? k + '#' + s.owner : '';
      }
      if (k.indexOf('g:') !== 0) return k;
      return state.google && typeof state.google.owner === 'string' && /^[0-9a-f]{32}$/.test(state.google.owner) ? 'g#' + state.google.owner : '';
    }

    /** 今の人のこの大会の、保存済みでない結果（古い順） */
    function queueFor(eventId) {
      var actor = queueActor();
      return queueStore && actor
        ? queueAll().filter(function (e) {
            return e.actor === actor && e.eventId === eventId;
          })
        : [];
    }

    /** 下書きの持ち主（保存待ちの持ち主と同じ。保存待ちを使わないログインは画面の人） */
    function draftOwner() {
      return queueActor() || actorKey();
    }

    function queueIsProblem(e) {
      // after: 前の版の運営画面が入れた「前の保存待ちの後に続く」保存待ち（仮の版で送るので、自動では送らない。取り消してもらう）
      return !QUEUE_ACTIVE[e.state] || !!e.manual || !!queueStalled[e.id] || !!e.after;
    }

    /**
     * 試合ごとに画面に重ねる保存待ち。1 試合 1 件（別のタブが同時に入れて 2 件になったときは、保存できていない方を先に。
     * 後の方は同じ版で送るので、サーバーが競合として拒む）
     */
    function queueByMatch(eventId) {
      var map = {};
      queueFor(eventId).forEach(function (e) {
        if (!map[e.matchId] || (queueIsProblem(e) && !queueIsProblem(map[e.matchId]))) map[e.matchId] = e;
      });
      return map;
    }

    function queueActive(eventId) {
      return queueFor(eventId).some(function (e) {
        return !queueIsProblem(e);
      });
    }

    /** 利用者の確認が要る（失敗・競合・自動では確かめられない）結果の数 */
    function queueProblems(eventId) {
      return queueHidden(eventId) + queueFor(eventId).filter(queueIsProblem).length;
    }

    /** この大会の保存待ちがなくなる（または確認待ちだけになる）まで待つ */
    function queueIdle(eventId) {
      if (!queueActive(eventId)) return Promise.resolve();
      if (queueProblems(eventId)) return Promise.resolve('problem');
      return new Promise(function (resolve) {
        queueWaiters.push({ eventId: eventId, resolve: resolve, trouble: queueTrouble[eventId] || 0 });
        pumpQueue();
      });
    }

    function wakeWaiters() {
      queueWaiters = queueWaiters.filter(function (w) {
        // 別の大会へ移った: その大会の保存待ちは送らないので待たない（待っていた操作は送らずに知らせる）
        var troubled = w.eventId === state.eventId && (queueProblems(w.eventId) || (queueTrouble[w.eventId] || 0) !== w.trouble);
        if (w.eventId === state.eventId && queueActive(w.eventId) && !troubled) return true;
        // 待つ間に利用者の判断を待つ保存待ちができた・保存できずに外された: 待っていた操作は送らない（後で直されても、確かめ直してもらう。Codex 監査 B-17・B-18）
        w.resolve(troubled ? 'problem' : '');
        return false;
      });
    }

    /** 入力をそのまま比べられる形にする（空欄 = null、数字の文字列 = 数） */
    function numOrNull(v) {
      if (v === null || v === undefined || v === '') return null;
      var n = Number(v);
      return isNaN(n) ? null : n;
    }

    /** 保存待ちの結果を重ねた試合の表示（サーバーの確定値は変えない。順位などは再計算しない） */
    /** 試合の形式（形式・Best of・1 セットの Best of）が同じか（サーバーの sameMatchSpec_ と同じ） */
    function sameSpec(a, b) {
      return !!a && !!b && a.format === b.format && Number(a.bestOf) === Number(b.bestOf) && (a.format !== 'sets' || Number(a.setBestOf) === Number(b.setBestOf));
    }

    function overlayMatch(m, e) {
      var p = e.payload;
      var spec = m.spec || { format: 'legs', bestOf: m.bestOf };
      var sets = spec.format === 'sets';
      var o = {};
      Object.keys(m).forEach(function (k) {
        o[k] = m[k];
      });
      o.base = m; // サーバーの内容（保存待ちで止めている間の、隠した予定・特殊な結果の欄はこれで作る）
      var l1 = numOrNull(p.p1Legs);
      var l2 = numOrNull(p.p2Legs);
      var s1 = sets ? numOrNull(p.p1Sets) : null;
      var s2 = sets ? numOrNull(p.p2Sets) : null;
      o.status = p.status;
      o.storedStatus = p.status;
      o.storedP1Legs = l1;
      o.storedP2Legs = l2;
      o.storedP1Sets = sets ? s1 || 0 : 0;
      o.storedP2Sets = sets ? s2 || 0 : 0;
      o.resultType = p.resultType || undefined;
      o.resultNote = p.resultType ? p.note || '' : '';
      o.problems = [];
      o.draw = false;
      o.winnerId = null;
      if (p.resultType) o.winnerId = p.winnerSide === 1 ? m.p1.id : p.winnerSide === 2 ? m.p2.id : null;
      else if (p.status === 'final') {
        var a = sets ? s1 : l1;
        var b = sets ? s2 : l2;
        if (a === b) o.draw = true;
        else o.winnerId = a > b ? m.p1.id : m.p2.id;
      }
      o.p1 = { id: m.p1.id, name: m.p1.name, legs: p.resultType === 'walkover' ? null : l1, sets: s1 };
      o.p2 = { id: m.p2.id, name: m.p2.name, legs: p.resultType === 'walkover' ? null : l2, sets: s2 };
      o.confirmedAt = '';
      o.queued = e;
      return o;
    }

    /** 試合結果タブなどで使う試合の表示: 保存待ちがあれば重ねる */
    function withQueue(list, eventId) {
      if (!queueStore) return list;
      var map = queueByMatch(eventId);
      return list.map(function (m) {
        if (!map[m.id]) return m;
        // サーバーの版が変わった（別の人の変更・前の試合の訂正で対戦者が変わったなど）: サーバーの内容を出し、入力は案内の中だけに出す
        var e = map[m.id];
        // サーバーが拒んだ（結果が分からなかったことのない）保存待ち: 確定・勝者として重ねない（入力は案内の中だけに出す。Codex 監査 B-18）
        // 結果が分からなかった後に競合した（別の人の変更）保存待ちも重ねない（Codex 監査 B-22）
        // 状態を端末に書けず止めた保存待ち（端末には送る前の状態が残る）も重ねない（Codex 監査 B-23）
        if (e.state === 'conflict' || (e.state === 'failed' && !e.unsure) || queueStalled[e.id]) return Object.assign({}, m, { queued: e });
        // 版か形式が違う（形式の変更は版を変えない）: 入力した点数を今の形式で数えて見せない（案内の中だけに入力した単位で出す）
        return e.rev === m.rev && (!e.payload.spec || sameSpec(e.payload.spec, m.spec)) ? overlayMatch(m, e) : Object.assign({}, m, { queued: e });
      });
    }

    /**
     * 進出の確認の表示を使わせない（試合結果が変わる。読み込み中の確認の応答も捨てる）。
     * advPreviewEpoch は、この大会の試合結果が変わるたびに増える（このタブの入力・別のタブの保存待ちの変化）。削除の前のファイル保存の確かめにも使う
     */
    var advPreviewEpoch = 0;
    function invalidateAdvPreview() {
      advPreviewEpoch++;
      if (state.ui) state.ui.advPreview = null;
    }

    /**
     * 保存待ち・保存できていない試合結果があれば知らせて true（その結果を前提にする操作の前に確かめる）。
     * sub の分からないログインでこの大会の Google の保存待ちが端末にあるときも true（だれの分か分からないので止める）
     */
    function queuePending(eventId) {
      // 応答を待つ保存（従来の保存・まとめて確定）の結果が分からない: 確かめるまで、その結果を前提にする操作をさせない（Codex 監査 B-11）
      if (unsureSaveFor(eventId)) {
        toast('error', '保存できたか分からない試合結果があります。画面の上の案内の「同じ操作としてもう一度送る」か「サーバーで確かめて取り消す」で確かめてから、もう一度押してください。');
        return true;
      }
      var hidden = queueHidden(eventId);
      if (!queueFor(eventId).length && !hidden) return false;
      var other = eventId !== state.eventId; // 保存待ちは開いている大会の分だけ送る（前期の分は前期を開くと送る）
      if (hidden && !other && obsoleteStaffEntries(eventId).length) toast('error', 'この端末に、スタッフのログイン（管理パスワード）で残した保存待ちがあります。「試合結果」タブの「サーバーで確かめて片付ける」で片付けてから、もう一度押してください。');
      else toast('error', hidden ? 'この端末に、別のログイン（または前のログイン）で入力した' + (other ? '前期の大会' : 'この大会') + 'の保存待ちの試合結果があります。入力した人でログインして保存を終えるか取り消してから操作してください（Google のログインが古いときは、ログインし直してください）。' : other ? '前期の大会に保存待ち・保存できていない試合結果があります。前期の大会を開いて保存を終えてから、もう一度押してください。' : '保存待ち・保存できていない試合結果があります。保存が終わってから（保存できていない結果は「試合結果」タブで確かめてから）、もう一度押してください。');
      pumpQueue();
      return true;
    }

    /** sub の分からない Google ログイン: この大会の Google の保存待ちの数（だれの分か分からない） */
    function queueHidden(eventId) {
      if (!queueStore) return 0;
      var actor = queueActor();
      return queueAll().filter(function (e) {
        return e.eventId === eventId && e.actor !== actor;
      }).length;
    }

    /**
     * 試合結果を保存する。キューが使えれば端末に書いてすぐ表示し、送るのは後ろで行う。
     * 戻り値: Promise（キュー: すぐ true / 従来の保存: mutate の結果）
     */
    function saveResult(m, payload, okMessage, cleanup) {
      // 入力したときの試合の形式を添える（形式が変わった後に、古い形式の入力を別の形式として数えさせない）
      if (m.spec) payload.spec = sentSpec(m);
      if (unsureSave[m.id] !== undefined) {
        toast('error', 'この試合は、保存できたか分からない結果があります。画面の上の案内の「同じ操作としてもう一度送る」か「サーバーで確かめて取り消す」で確かめてから入力してください。');
        return Promise.resolve(false);
      }
      if (heldUnsure(m.id)) {
        toast('error', 'この試合は、保存できたか分からないまま取り消した結果があります。最新の内容を読み込んでから入力してください。');
        if (state.detail) loadDetail(state.detail.event.id, true);
        return Promise.resolve(false);
      }
      // 進出の確認の表示は、結果を変えたら作り直してもらう（確認した内容と違う進出にしない）
      invalidateAdvPreview();
      if (state.detail && queueStore && queueActor()) {
        // 1 試合に保存待ちは 1 件だけ（別のタブで入れた分も含む）。送る版はサーバーの版だけ
        var queued = queueFor(state.detail.event.id).some(function (e) {
          return e.matchId === m.id;
        });
        // 同じ端末に別のログインで入れたこの試合の保存待ちがある: 2 件目を入れない（中身・持ち主は見せない。Codex 監査 B-19）
        var me = queueActor();
        var others = queueAll().some(function (e) {
          return e.eventId === state.detail.event.id && e.matchId === m.id && e.actor !== me;
        });
        if (others) {
          toast('error', 'この端末に、別のログインで入れたこの試合の保存待ちがあります。そのログインで保存（または取り消し）が済んでから入力してください。');
          return Promise.resolve(false);
        }
        var server = null;
        state.detail.stages.some(function (st) {
          return stageSections(st).some(function (sec) {
            return sec.matches.some(function (x) {
              if (x.id === m.id) server = x;
              return !!server;
            });
          });
        });
        if (queued || !server || payload.rev !== server.rev) {
          toast('error', queued ? 'この試合には保存待ち（または保存できていない結果）があります。保存が終わってから（保存できていなければ確かめてから）、もう一度入力してください。' : '表示が最新ではありません。最新の内容を読み込みます。確かめてから、もう一度押してください。');
          if (queued) render();
          else loadDetail(state.detail.event.id, true);
          return Promise.resolve(false);
        }
      }
      if (!queueOn || !state.detail || !queueActor()) {
        return mutate('saveMatchResult', payload, okMessage).then(function (data) {
          if (data) {
            if (cleanup) cleanup();
            render();
          }
          return data;
        });
      }
      var eventId = state.detail.event.id;
      var actor = queueActor();
      var id = newRequestId();
      var e = {
        v: 1,
        id: id,
        seq: nextQueueSeq(),
        ep: QUEUE_EP,
        actor: actor,
        eventId: eventId,
        matchId: m.id,
        rev: payload.rev,
        sides: [m.p1 ? m.p1.id : '', m.p2 ? m.p2.id : ''], // 入力したときの対戦者（「入力し直す」で勝者・点数を別の選手に付けない）
        payload: payload,
        okMessage: typeof okMessage === 'string' ? okMessage : '',
        state: 'queued',
        message: '',
        createdAt: Date.now(),
      };
      if (!queueSave(e)) return queueWriteFailed(m, payload, okMessage, cleanup);
      queueMine[e.id] = true;
      if (cleanup) cleanup();
      afterEnqueue();
      return Promise.resolve(true);
    }
    var queueSeq = 0;
    /** 送る順の番号: 端末に残っている保存待ちより必ず後（端末の時計が戻っても、前に入れた訂正より先に送らない。Codex 監査 B-17） */
    function nextQueueSeq() {
      var seq = Date.now() * 1000 + (++queueSeq % 1000);
      queueAll().forEach(function (x) {
        if (x.seq >= seq) seq = x.seq + 1;
      });
      return seq;
    }
    // 結果が分からないまま取り消した試合 { 試合 ID: 取り消した後の queueSavedEpoch }。取り消した後に始めた読み込みで
    // サーバーの内容を読み直すまで入力させない（setDetail で外す）
    var unsureHold = {};
    // 応答を待つ保存（従来の保存・まとめて確定）の結果が分からない試合 { 試合 ID: requestId }（Codex 監査 B-10）。
    // 読み直しでは外さない。同じ requestId で送り直して保存できるか、サーバーに取り消しを確かめるまで入力させない
    // shortcut: このタブの中だけ（ページを読み込み直すと requestId ごと失われる。main の応答を待つ操作と同じ）
    var unsureSave = {};
    var unsureSent = {}; // { 試合 ID: 送った結果 }（止めている間の表示用）
    var unsureSaveEvent = {}; // { requestId: 大会 ID }
    function heldUnsure(matchId) {
      return unsureHold[matchId] !== undefined || unsureSave[matchId] !== undefined;
    }
    function releaseUnsureSave(requestId) {
      Object.keys(unsureSave).forEach(function (id) {
        if (unsureSave[id] === requestId) {
          delete unsureSave[id];
          delete unsureSent[id];
        }
      });
      delete unsureSaveEvent[requestId];
    }
    /** この大会に結果の分からない応答を待つ保存がある（except: その要求自身の送り直しは止めない。止めている保存どうしも） */
    function unsureSaveFor(eventId, except) {
      if (except && unsureSaveEvent[except] !== undefined) return false;
      return Object.keys(unsureSaveEvent).some(function (rid) {
        return unsureSaveEvent[rid] === eventId;
      });
    }
    function holdUnsure(matchId) {
      queueSavedEpoch++; // 取り消す前に始めた読み込みは使い回さない・保存の後の内容として扱わない
      unsureHold[matchId] = queueSavedEpoch;
    }
    var queueSavedEpoch = 0; // 保存待ちが保存できるたびに増える（どの大会でも・どのタブでも）
    var queueMine = {}; // このタブで入力した保存待ち { id: true }。保存できたら、どのタブが送ってもこのタブで知らせる
    var queueSaved = {}; // 前に知らせてから保存できた試合 { 試合 ID: 状態 }
    var queueLastMessage = '';

    /** 保存できた（このタブで入力したものだけ知らせる） */
    function queueNoteSaved(e) {
      if (!queueMine[e.id]) return;
      delete queueMine[e.id];
      queueSaved[e.matchId] = e.payload.status;
      queueLastMessage = Object.keys(queueSaved).length === 1 ? e.okMessage || '' : '';
    }

    function queueWriteFailed(m, payload, okMessage, cleanup) {
      toast('error', 'この端末に入力を保存できなかったため、保存が終わるまで待つ方式で送ります（ブラウザの保存領域がいっぱい・プライベートモードなど）。');
      queueOn = false;
      try {
        return saveResult(m, payload, okMessage, cleanup);
      } finally {
        queueOn = true;
      }
    }

    function afterEnqueue() {
      paintQueue();
      render();
      pumpQueue();
    }

    /** 保存の状態（画面右上）。正常に進んでいるときは件数だけ */
    function paintQueue() {
      var indicator = doc.getElementById('busy-indicator');
      if (!indicator || state.busy) return;
      var list = state.eventId ? queueFor(state.eventId) : [];
      // 保存待ちがなくなったら 1 回だけ知らせる（1 件ずつは知らせない）
      var savedIds = Object.keys(queueSaved);
      if (!list.length && savedIds.length && !pumping) {
        var allFinal = savedIds.every(function (k) {
          return queueSaved[k] === 'final';
        });
        toast('ok', savedIds.length === 1 && queueLastMessage ? queueLastMessage : savedIds.length + ' 試合の結果を' + (allFinal ? '確定' : '保存') + 'しました。');
        queueSaved = {};
      }
      var problems = list.filter(queueIsProblem).length;
      var active = list.length - problems;
      var text = '';
      if (problems) text = '保存できていない結果 ' + problems + ' 件' + (active ? '・保存待ち ' + active + ' 件' : '');
      else if (active) text = (pumping ? '保存中' : '保存待ち') + ' ' + active + ' 件';
      indicator.textContent = text;
      indicator.classList.toggle('busy-indicator--warn', !!problems);
      doc.body.classList.toggle('has-queue', !!text);
    }

    /**
     * 送るときの認証: その結果を入力した人が、今この画面で操作している人のときだけ（別の人・この画面のものでない
     * ログインでは送らない。送れない分は、その人がその画面を開いたときに送る）
     */
    function authFor(e) {
      if (!e.actor || e.actor !== queueActor()) return null;
      if (e.actor === 'admin') return state.adminKey ? { adminKey: state.adminKey } : null;
      if (e.actor.indexOf('staff:' + e.eventId + '#') === 0) {
        var s = staffLogin(e.eventId);
        return s ? { session: s.session } : null;
      }
      if (e.actor.indexOf('g#') === 0 && state.google) return { session: state.google.session };
      return null;
    }

    function scheduleQueue(ms) {
      if (queueTimer) clearTimeout(queueTimer);
      queueTimer = setTimeout(function () {
        queueTimer = null;
        pumpQueue();
      }, ms);
    }

    /** 次に送る結果（開いている大会の分だけ、古い順。ログインのない人・待ち時間中のものは飛ばす） */
    function nextQueueEntry(all) {
      var now = Date.now();
      var wait = 0;
      var pick = null;
      // 別のログインが入れた訂正（前の試合の勝者を変えうる）より後の分は先に送らない（決勝を古い対戦者のまま保存しない。Codex 監査 B-18）
      var actor = queueActor();
      var hiddenFix = Infinity;
      all.forEach(function (e) {
        if (e.eventId === state.eventId && e.actor !== actor && e.payload && e.payload.correction && e.seq < hiddenFix) hiddenFix = e.seq;
      });
      all.some(function (e) {
        if (!state.eventId || e.eventId !== state.eventId) return false;
        // 利用者の判断を待つ保存待ち（自分の分）より後の分は先に送らない（準決勝の訂正を残したまま決勝を送らない。Codex 監査 B-16）
        if (queueIsProblem(e)) return !!authFor(e);
        if (e.nextAt && e.nextAt > now) {
          // 待ち時間中の保存待ち（準決勝の訂正など）より後の分を先に送らない（決勝が古い対戦者のまま保存される。Codex 監査 B-15）
          wait = e.nextAt - now;
          return true;
        }
        if (!authFor(e)) return false;
        if (e.seq > hiddenFix) return true;
        pick = e;
        return true;
      });
      return { entry: pick, wait: wait };
    }

    /** 後ろで 1 件ずつ送る。ほかの書き込み（runMutation）を送っている間は待つ */
    function pumpQueue() {
      if (!queueStore) return;
      paintQueue();
      wakeWaiters();
      if (pumping || mutationInFlight) return;
      if (win.navigator && win.navigator.onLine === false) return; // 'online' で再開する
      var next = nextQueueEntry(queueAll());
      if (!next.entry) {
        if (next.wait) scheduleQueue(next.wait);
        return;
      }
      pumping = true;
      paintQueue();
      var run = function () {
        return processQueue().catch(function (err) {
          console.error('queue', err);
        });
      };
      var done = function () {
        pumping = false;
        paintQueue();
        wakeWaiters();
        pumpQueue();
      };
      (queueLock ? queueLock.request('tpoc-queue', run) : run()).then(done, done);
    }

    /** ロックの中: 端末の最新の内容を読み直して 1 件を送る（1 件 = 1 要求。requestId は保存待ちの ID のまま変えない） */
    function processQueue() {
      var next = nextQueueEntry(queueAll()).entry;
      if (!next) return Promise.resolve();
      // その保存待ちのロックの中で読み直して送る（取り消し・送り直しの判断と行き違わない）
      return entryLock(next.id, function () {
        var pick = queueRead(QUEUE_PREFIX + next.id);
        if (!pick || pick.state === 'discarded' || !queueHere(pick)) return null;
        if (nextQueueEntry([pick]).entry !== pick) return null; // 読み直したら送る時ではなかった（確認待ち・待ち時間中）
        // 前に送ったまま結果が分からない（送っていたタブが閉じた・ページを読み込み直した）: 同じ requestId で確かめる
        if (pick.state === 'sending' || pick.state === 'unconfirmed' || pick.unsure) return verifyQueue(pick);
        pick.state = 'sending';
        pick.message = '';
        if (!queueSave(pick)) return queueStall(pick);
        paintQueue();
        return sendQueueEntry(pick, false);
      });
    }

    function sendQueueEntry(e, uncertain) {
      var request = queueApi.prepare('saveMatchResult', e.payload, e.id);
      if (!authFor(e)) {
        e.state = 'retry';
        if (!queueSave(e)) queueStall(e);
        return Promise.resolve();
      }
      queueSending = e;
      mutationEpoch++; // 送る前に始めた読み込み（loadDetail）の応答で、保存の結果を上書きしない
      // 送った大会・人の画面を表示中なら、応答は変わった試合だけでよい（違っていればサーバーが全体を返す）
      if (state.detail && state.detail.viewToken && state.detail.event.id === e.eventId && queueActor() === e.actor) request.respond = { delta: state.detail.viewToken };
      var sentVersion = detailVersion;
      return queueApi.send(request, uncertain).then(
        function (data) {
          queueSending = null;
          mutationEpoch++;
          // 取り消した要求（サーバーは実行していない。取り消しの答えが届かなかった）: 保存できたと知らせず、送り直さずに外す
          if (data && data.cancelled) return queueCancelledOnServer(e, data.partial);
          queueSavedEpoch++;
          queueRemove(e);
          queueNoteSaved(e);
          applyQueueResult(e, data, sentVersion);
        },
        function (err) {
          queueSending = null;
          mutationEpoch++;
          queueFailed(e, err);
        }
      );
    }

    /** 保存済みの応答: 送った大会・人の画面のままなら、サーバーの内容を反映する（保存待ちの表示は消さない。重ね直す） */
    function applyQueueResult(head, data, sentVersion) {
      var here = state.detail && state.detail.event.id === head.eventId && queueActor() === head.actor;
      if (data && data.publication && data.publication.failed) warnPublication(data);
      if (!here) return;
      // 送った後に表示の内容が新しく置き換わった: 古いかもしれない応答の内容は当てず、読み直す
      if (sentVersion !== detailVersion) {
        loadDetail(head.eventId, true);
        return;
      }
      if (data && data.detail) {
        setDetail(data.detail);
        renderBackground();
        return;
      }
      var expanded = data && data.detailDelta ? global.TPAdminIO.expandDetailDelta(state.detail, data.detailDelta) : null;
      if (expanded) {
        setDetail(expanded);
        renderBackground();
        return;
      }
      // 前の送信で保存済み（応答に内容がない）・差分を当てられなかった: 読み直す
      loadDetail(head.eventId, true);
    }

    var AUTO_RETRY_LIMIT = 3;

    /** 保存待ちの状態が変わった: 開いている大会なら試合の印・案内を描き直す */
    function queueRepaint(eventId) {
      if (state.detail && state.detail.event.id === eventId) renderBackground();
    }

    function queueFailed(e, err) {
      // 送っている間に別のタブで取り消された: 書き戻さない（取り消した保存待ちを作り直さない）
      if (!queueStillThere(e)) {
        paintQueue();
        return queueRepaint(e.eventId);
      }
      var code = err && err.code;
      var now = Date.now();
      e.message = (err && err.message) || 'エラーが発生しました。';
      if (code === 'ACTOR_CHANGED') {
        // ログイン・開いている大会が変わった（送り直しの回数には数えない）
        e.state = 'retry';
        if (!queueSave(e)) queueStall(e);
        return queueRepaint(e.eventId);
      }
      e.tries = (e.tries || 0) + 1;
      // 試合が見つからない（NOT_FOUND）も外さない: 権限が一時的に外れただけのこともある。下の「保存失敗」で残し、利用者に取り消してもらう
      var partial = code === 'UNCONFIRMED' && err.cause && err.cause.code === 'PARTIAL_WRITE';
      if (partial || code === 'PARTIAL_WRITE') {
        // 途中まで書き込まれた: 試合の行が送った内容でも、勝ち上がりなどの反映が終わっていないかもしれない。
        // 「保存済み」とはせず、利用者に確かめてもらう（ほかの書き込みも止める）
        e.state = 'failed';
        e.manual = true;
        e.message = ((partial ? err.cause.message : err.message) || '保存が途中で止まりました。') + '「最新に更新」で内容を確かめてから、入力し直すか取り消してください。';
        if (!queueSave(e)) queueStall(e);
        return queueRepaint(e.eventId);
      }
      // 一度でも結果が分からなかった保存待ちは、その後の応答が何であっても新しい requestId で入力し直させない。
      // INTERNAL は書き込んだ後の失敗（重複防止の記録など）のこともあるので、結果が分からなかったものとして扱う
      if (code === 'UNCONFIRMED' || code === 'INTERNAL') e.unsure = true;
      var cause = code === 'UNCONFIRMED' && err.cause ? err.cause.code : '';
      if (cause === 'CONFLICT' || cause === 'ALREADY_FINAL') {
        // 同じ requestId で送り直したが、サーバーはこの要求を実行した記録を持たず、試合の版は変わっていた:
        // 別の人の変更（同じ点数でも）か、この端末の保存か確かめられない。保存済みとはせず、同じ試合の後の保存待ちも止める
        e.state = 'conflict';
        e.message = '保存できたか確認できないうちに、サーバーの内容が変わりました。表示されている最新の内容を確かめてから、入力し直すか取り消してください。';
        if (!queueSave(e)) queueStall(e);
        queueRepaint(e.eventId); // 読み直しを待つ間も、競合した結果を勝者として出さない（Codex 監査 B-22）
        if (state.detail && state.detail.event.id === e.eventId) loadDetail(e.eventId, true);
        return;
      }
      if (code === 'UNCONFIRMED' && !AUTH_ERRORS[cause]) {
        // 結果が分からない: 同じ requestId で送り直して確かめる（サーバーは実行済みなら保存済みと返す）
        e.state = 'unconfirmed';
        e.nextAt = now + Math.min(60000, 3000 * e.tries);
      } else if (AUTH_ERRORS[code] || AUTH_ERRORS[cause]) {
        // ログインが切れた（結果が分からなかった後の送り直しも）: 結果が分からない印と requestId は残して、ログインし直してもらう（Codex 監査 B-14）
        e.state = 'retry';
        e.message = 'ログインし直すと保存を再開します。';
        // 管理用の設定がない: 同じログインのまま送り直し続けない（設定を直してから「もう一度送る」。Codex 監査 B-15）
        if ((AUTH_ERRORS[code] ? code : cause) === 'AUTH_NOT_CONFIGURED') {
          e.manual = true;
          e.message = 'サーバーの管理用の設定がないため送れませんでした。設定を直してから、もう一度送ってください。';
        }
        // 送ったログインが今の画面のログインのときだけ、ログアウトの扱いにする
        if (queueActor() === e.actor) handleError(AUTH_ERRORS[code] ? err : err.cause);
      } else if (code === 'BUSY' || code === 'INTERNAL' || code === 'STORAGE_UNAVAILABLE') {
        // サーバーが実行しなかった（混雑・一時的な障害）: 待って同じ requestId で送り直す
        e.state = 'retry';
        e.nextAt = now + Math.min(60000, 2000 * e.tries);
        if (e.tries > AUTO_RETRY_LIMIT + 2) e.manual = true;
      } else {
        e.state = code === 'CONFLICT' || code === 'ALREADY_FINAL' ? 'conflict' : 'failed';
        toast('error', '試合結果を保存できませんでした: ' + e.message);
      }
      if (!queueSave(e)) queueStall(e);
      if (queueIsProblem(e)) noteQueueTrouble(e);
      // 拒まれた結果を、読み直しを待つ間も勝者として出さない: 先に描き直す（Codex 監査 B-21）
      queueRepaint(e.eventId);
      if ((e.state === 'conflict' || e.state === 'failed') && state.detail && state.detail.event.id === e.eventId) loadDetail(e.eventId, true);
    }

    /**
     * 結果が分からない保存待ち（送っていたタブが閉じた・応答が届かなかった）を確かめる: 同じ requestId で送り直す。
     * サーバーは実行済みなら保存済みと返し、途中で止まっていれば PARTIAL_WRITE を返す。試合の行がこの入力と同じでも
     * 保存済みとはしない（別の人が同じ点数を保存した・途中で止まった書き込みと区別できないため）
     */
    function verifyQueue(pick) {
      if ((pick.tries || 0) > AUTO_RETRY_LIMIT) {
        // 何度送っても分からない: 自動では送らず、利用者に選んでもらう（ほかの操作を待たせ続けない）
        pick.state = 'unconfirmed';
        pick.manual = true;
        pick.message = pick.message || '保存できたか確認できませんでした。通信を確かめてから、もう一度送ってください。';
        if (!queueSave(pick)) queueStall(pick);
        queueRepaint(pick.eventId);
        return Promise.resolve();
      }
      pick.state = 'sending';
      pick.unsure = true;
      if (!queueSave(pick)) return Promise.resolve(queueStall(pick));
      return sendQueueEntry(pick, true);
    }

    /**
     * 管理パスワードが変わる前のスタッフのログインで残した、この大会の保存待ち（Codex 監査 B-10）。前のログインはもう使えないので
     * 送れない。サーバーの重複防止の印はスタッフでは大会ごと（パスワードによらない）なので、今のスタッフのログインで
     * 同じ requestId の取り消しを問い合わせて片付けられる（点数は見せない）
     */
    function obsoleteStaffEntries(eventId) {
      var me = queueActor();
      if (!queueStore || !me) return [];
      // スタッフのログインでは前のパスワードの分。主催者・共同主催者・管理者のログインでは、この端末のスタッフの分すべて
      // （スタッフのログインがこの端末にない: 管理パスワードを外した・ログアウトした。Codex 監査 B-11）
      var asStaff = me.indexOf('staff:' + eventId + '#') === 0;
      if (!asStaff && me.indexOf('staff:') === 0) return [];
      return queueAll().filter(function (e) {
        return e.eventId === eventId && e.actor !== me && String(e.actor).split('#')[0] === 'staff:' + eventId;
      });
    }
    function resolveObsoleteStaff(eventId) {
      var auth = currentAuth();
      if (!auth) return;
      var clickedAt = Date.now();
      var asStaff = queueActor().indexOf('staff:') === 0;
      var partial = 0;
      var failed = 0;
      var full = 0; // 端末に印を書けず外せなかった（知らせは queueStall が出す）
      var chain = Promise.resolve();
      obsoleteStaffEntries(eventId).forEach(function (e) {
        chain = chain.then(function () {
          return entryLock(e.id, function () {
            if (!queueStillThere(e)) return null;
            return cancelOnServer(e, auth, asStaff ? '' : eventId).then(
              function (res) {
                var cur = queueRead(QUEUE_PREFIX + e.id);
                if (!cur || cur.state === 'discarded') return;
                queueSavedEpoch++; // どの答えでも、問い合わせより前の読み込みを使い回さない（Codex 監査 B-16・B-17）
                // 途中まで書き込まれた: 知らせた後にもう一度押されるまで残す（確かめずに外さない。Codex 監査 B-12）
                if (res.partial && !(cur.partialSeenAt && clickedAt > cur.partialSeenAt)) {
                  partial++;
                  markPartial(cur);
                  return;
                }
                // 取り消せた（実行していない）: 別のタブに「保存できた」と取り違えさせないよう、外す前に印を付ける。
                // 印を書けなければ外さない（Codex 監査 B-19。利用者の取り消しと同じ）
                if (!res.executed) {
                  cur.state = 'discarded';
                  if (!queueSave(cur)) {
                    full++;
                    queueStall(cur);
                    return;
                  }
                  noteQueueTrouble(cur);
                }
                queueRemove(cur);
              },
              function () {
                failed++;
              }
            );
          });
        });
      });
      return chain.then(function () {
        if (partial) toast('error', '途中まで書き込まれた可能性のある保存が ' + partial + ' 件あります（もう送られません）。「最新に更新」で勝ち上がり・順位などを確かめてから、もう一度「サーバーで確かめて片付ける」を押してください。');
        if (failed) toast('error', failed + ' 件はサーバーで確かめられなかったため、残しています。通信できるときに、もう一度押してください。');
        if (!partial && !failed && !full) toast('ok', '片付けました。最新の内容を読み直します。');
        paintQueue();
        wakeWaiters();
        if (state.eventId) loadDetail(state.eventId, true);
        else render();
      });
    }

    /**
     * 結果の分からない保存待ちを外す前に、同じ requestId でサーバーに取り消しを問い合わせる（Codex 監査 B-8）。
     * 届いていなければ後から届いても実行されず（cancelled）、実行済みなら executed。答えが得られなければ外さない
     */
    var queueCancelling = {};
    function cancelOnServer(e, withAuth, staffOf) {
      return new Promise(function (resolve, reject) {
        var auth = withAuth || authFor(e);
        if (!auth) return reject({ message: '入力した人でログインしてから取り消してください。' });
        // 点数は送らない（requestId だけで答えられる）。staffOf: 主催者などが、スタッフの保存待ちを大会ごとの印で問い合わせる
        var payload = staffOf ? { eventId: e.eventId, staffOf: staffOf } : { eventId: e.eventId };
        createFetchRunner(win, config.endpoint, function () {
          return auth;
        })(
          { action: 'saveMatchResult', payload: payload, requestId: e.id, cancel: true, timeoutMs: timeouts.mutate },
          function (res) {
            if (res && res.ok && res.data && (res.data.cancelled || res.data.executed)) resolve(res.data);
            else reject((res && res.error) || {});
          },
          function (err) {
            reject({ message: err && err.timeout ? '応答がありませんでした。' : '通信できませんでした。' });
          }
        );
      });
    }

    /**
     * 取り消し・「同じ操作としてもう一度送る」の判断と端末の書き換えは、その保存待ちのロック（tpoc-q:<id>。送るときも取る）の中で行う
     * （別のタブが送り始めるのと、このタブが外すのが行き違わないように。Codex 監査 B-10）。ロックの中では端末を読み直して判断する
     */
    function entryLock(id, fn) {
      return queueLock ? queueLock.request('tpoc-q:' + id, fn) : Promise.resolve(fn());
    }
    /** 保存できていない結果を利用者の操作で外す。keepInput なら、入力した結果を入力欄（下書き）に戻す */
    function queueDiscard(e, keepInput) {
      var clickedAt = Date.now(); // ロックを待つ前の押した時刻（途中まで書いた知らせより前に押したかを見る）
      return entryLock(e.id, function () {
        return queueDiscardNow(e, keepInput, false, clickedAt);
      });
    }

    /** サーバーで取り消し済みだった（取り消しの問い合わせの答え・送り直しへの答え）。途中まで書いていたら、確かめてもらってから外す */
    function queueCancelledOnServer(e, partial, clickedAt) {
      var cur = queueRead(QUEUE_PREFIX + e.id);
      if (!cur || cur.state === 'discarded') {
        paintQueue();
        return render();
      }
      // 知らせを出した後に押された取り消しだけで外す（知らせより前に続けて押した分では外さない。Codex 監査 B-11）
      if (partial && !(cur.partialSeenAt && clickedAt > cur.partialSeenAt)) {
        markPartial(cur);
        return queueRepaint(cur.eventId);
      }
      return queueDiscardNow(cur, false, true);
    }

    /**
     * 取り消した保存が途中まで書き込まれていた: もう送らない（確認待ち）にして、知らせた時刻を残す。知らせた後に押された
     * 取り消し・片付けだけで外す。前に知らせていても、送られる状態のまま残っていれば確認待ちに戻す（Codex 監査 B-13）
     */
    function markPartial(cur) {
      if (!cur.partialSeenAt) cur.partialSeenAt = Date.now();
      cur.unsure = true;
      cur.manual = true;
      cur.state = 'failed';
      cur.message = 'この保存は途中まで書き込まれた可能性があります（取り消し済みのため、この結果はもう送られません）。「最新に更新」で勝ち上がり・順位などの内容を確かめてから、もう一度「この入力を取り消す」を押してください。';
      if (!queueSave(cur)) queueStall(cur);
      noteQueueTrouble(cur);
    }

    function queueDiscardNow(e, keepInput, settled, clickedAt) {
      // 描いたときの内容でなく端末の今の内容で判断する（別のタブが送り直し始めた・結果が分からなくなったかもしれない）
      var cur = queueRead(QUEUE_PREFIX + e.id);
      if (!cur || cur.state === 'discarded') {
        paintQueue();
        return renderBackground(); // 別のタブで取り消された・保存済み（ロックを待つ間に移った画面の入力中の欄を消さない。Codex 監査 B-14）
      }
      // ロックを待つ間にログインが変わった: 前の人の保存待ちを外さない・入力を今の人の下書きにしない（Codex 監査 B-12）
      if (!settled && cur.actor !== queueActor()) {
        toast('error', '入力した人のログインが変わったため、取り消していません。入力した人でログインしてから操作してください。');
        paintQueue();
        return renderBackground();
      }
      // 入力欄に戻すのは、その大会を開いているときだけ（ロックを待つ間に別の大会へ移った: 外さない。点数も出さない。Codex 監査 B-13）
      if (!settled && keepInput && !(state.detail && state.detail.event.id === cur.eventId)) {
        toast('error', '入力した大会を開いてから「入力し直す」を押してください（保存待ちは残しています）。');
        paintQueue();
        return renderBackground();
      }
      if (e.manual) cur.manual = true; // 試合が見つからない一覧の表示用の印
      e = cur;
      // 選んだ保存待ちだけを外す（同じ試合に別のタブの保存待ちがあっても、それは送る）
      var unknown = !!e.unsure || e.state === 'unconfirmed' || e.state === 'sending';
      if (unknown && !settled) {
        if (queueCancelling[e.id]) return;
        queueCancelling[e.id] = true;
        toast('ok', 'サーバーで、この結果が保存されたかを確かめています…');
        return cancelOnServer(e).then(
          function (res) {
            delete queueCancelling[e.id];
            if (!res.executed) return queueCancelledOnServer(e, res.partial, clickedAt);
            // 実行済みだった: 保存できた結果として外す（入力し直させない）
            if (!queueStillThere(e)) return render();
            queueSavedEpoch++;
            queueRemove(e);
            toast('ok', 'この結果は保存されていました。最新の内容を読み直します。');
            paintQueue();
            wakeWaiters();
            if (state.eventId) loadDetail(state.eventId, true);
            else render();
          },
          function (err) {
            delete queueCancelling[e.id];
            toast('error', 'サーバーで確かめられなかったため、取り消していません（' + ((err && err.message) || '不明なエラー') + '）。通信できるときに、もう一度取り消してください。');
          }
        );
      }
      if (unknown) keepInput = false; // 結果が分からない: 新しい requestId で同じ結果を入れ直させない
      if (unknown) e.unsure = true; // 別のタブにも結果が分からなかったことを伝える（取り消しの印に残す）
      // 別のタブに「保存できた」と取り違えさせないよう、外す前に印を付ける。印を書けなければ外さない
      var before = { state: e.state, unsure: e.unsure };
      e.state = 'discarded';
      if (!queueSave(e)) {
        e.state = before.state;
        e.unsure = before.unsure;
        toast('error', 'この端末の保存領域がいっぱいのため、取り消せませんでした。ほかのタブ・サイトのデータを減らしてから、もう一度取り消してください。');
        return;
      }
      delete queueMine[e.id];
      noteQueueTrouble(e);
      queueRemove(e);
      // 結果が分からなかった保存待ち: サーバーの内容を読み直せるまで、その試合を入力させない（新しい要求で同じ結果を送らせない）
      if (unknown) holdUnsure(e.matchId);
      var now = null;
      if (keepInput) {
        // 入力した後に試合の形式が変わった（または今の形式が分からない）: 別の単位の欄に点数を戻さない。
        // 形式を持たない保存待ち（以前の版の画面で入れたもの）は、試合の版が同じとき（形式も変わっていない）だけ戻す
        if (state.detail && state.detail.event.id === e.eventId) {
          state.detail.stages.forEach(function (st) {
            stageMatches(st).forEach(function (mm) {
              if (mm.id === e.matchId) now = mm;
            });
          });
        }
        // 対戦者が変わった（前の試合の訂正など）: 勝者・点数は枠（1 番目・2 番目）で入れるので戻さない（Codex 監査 B-15）。
        // 対戦者の記録がない保存待ち（以前の版）は、試合の版が同じときだけ対戦者も同じとみなす
        var sidesChanged = !!now && (e.sides ? e.sides[0] !== (now.p1 ? now.p1.id : '') || e.sides[1] !== (now.p2 ? now.p2.id : '') : e.rev !== now.rev && !!e.payload.resultType);
        // 特殊な結果（種類・勝者・理由）は形式が変わっても欄に戻す（その時点の Leg 数だけは欄が戻さず知らせる。Codex 監査 B-14）
        var why = !now || sidesChanged || (!e.payload.resultType && (e.payload.spec ? !sameSpec(e.payload.spec, now.spec) : e.rev !== now.rev))
          ? (sidesChanged ? '入力した後にこの試合の対戦者が変わったため' : e.payload.spec ? '入力した後にこの試合の形式（Best of など）が変わったため' : '入力した後にこの試合が別の画面で変わったため')
          : '';
      }
      var p = e.payload;
      var sets = p.p1Sets !== undefined;
      var str = function (v) {
        return v === null || v === undefined ? '' : String(v);
      };
      var restored = keepInput
        ? p.resultType
          ? { actor: e.actor, rev: e.rev, spec: p.spec || (now && now.spec), sides: e.sides, type: p.resultType, winner: String(p.winnerSide || 1), note: p.note || '', l1: str(p.p1Legs), l2: str(p.p2Legs) }
          : { actor: draftOwner(), rev: e.rev, spec: p.spec || (now && now.spec), sides: e.sides, fromQueue: true, p1: str(sets ? p.p1Sets : p.p1Legs), p2: str(sets ? p.p2Sets : p.p2Legs), l1: sets ? str(p.p1Legs) : '', l2: sets ? str(p.p2Legs) : '' }
        : null;
      // このタブに別の入力しかけた内容がある（別のタブで入れた保存待ちを、このタブで「入力し直す」）: 上書きしない（Codex 監査 B-22）
      if (restored && !why) {
        var keys = p.resultType ? ['type', 'winner', 'note', 'l1', 'l2'] : ['p1', 'p2', 'l1', 'l2'];
        var mine = p.resultType ? state.specialDraft[e.matchId] : state.drafts[e.matchId];
        if (mine && mine.actor === restored.actor && keys.some(function (k) { return (mine[k] || '') !== restored[k]; })) why = 'この試合には、この画面で入力しかけた別の内容があるため';
        // 開いている特殊な結果の欄に入力しかけた値（下書きに持たない）も見る: 欄ごとに混ぜて戻さない（Codex 監査 B-23）
        var form = {};
        ['type', 'winner', 'note', 'l1', 'l2'].forEach(function (k) {
          var x = doc.getElementById('sp-' + e.matchId + '-' + k);
          if (x) form[k] = x.value;
        });
        var typed = form.type !== undefined && (form.note || form.l1 || form.l2 || form.type !== 'walkover' || form.winner !== '1');
        if (!why && p.resultType && typed && ['type', 'winner', 'note', 'l1', 'l2'].some(function (k) { return form[k] !== restored[k]; })) why = 'この試合には、この画面で入力しかけた別の内容があるため';
      }
      if (keepInput && why) {
        keepInput = false;
        var legsWas = p.p1Legs !== undefined && p.p1Legs !== null && p.p1Legs !== '' ? p.p1Legs + ' - ' + p.p2Legs + ' Legs' : '';
        var was = p.resultType ? '特殊な結果（' + (p.winnerSide === 2 ? '勝者は 2 番目の選手' : '勝者は 1 番目の選手') + '・理由「' + (p.note || '') + '」' + (legsWas ? '・' + legsWas : '') + '）' : sets ? p.p1Sets + ' - ' + p.p2Sets + ' Sets' + (legsWas ? '（' + legsWas + '）' : '') : legsWas;
        // 知らせ（消える）だけでなく、閉じるまで残る「戻せなかった入力」にも出す（Leg 数を含めて。Codex 監査 B-21）
        if (was) (state.lostInput[e.matchId] = state.lostInput[e.matchId] || []).push({ actor: draftOwner(), eventId: e.eventId, name: '入力していた結果', value: was });
        toast('error', why + '、入力欄には戻していません。今の内容を確かめて入力し直してください。' + (was ? '（入力していた結果: ' + was + '）' : ''));
      }
      if (keepInput) {
        state.editing[e.matchId] = true; // 確定済みの試合の訂正なら、訂正の欄を開いたままにする（閉じた欄では下書きが捨てられる）
        if (p.resultType) {
          // 特殊な結果: 種類・勝者・理由・Leg を特殊な結果の欄に戻す
          state.specialOpen[e.matchId] = true;
          state.specialDraft[e.matchId] = restored;
        } else state.drafts[e.matchId] = restored;
      }
      paintQueue();
      wakeWaiters();
      if (state.eventId) loadDetail(state.eventId, true);
      else render();
    }

    function queueResend(e) {
      return entryLock(e.id, function () {
        queueResendNow(e);
      });
    }
    function queueResendNow(e) {
      // ロックを待つ間に別の画面へ移ったかもしれない: その画面の入力中の欄を消さない（Codex 監査 B-15）
      if (!queueStillThere(e)) return renderBackground(); // 別のタブで取り消された・保存済み
      e = queueRead(QUEUE_PREFIX + e.id); // 端末の今の内容（結果が分からなかった印 unsure を落とさない）
      if (e.actor !== queueActor()) {
        toast('error', '入力した人のログインが変わったため、送っていません。入力した人でログインしてから操作してください。');
        paintQueue();
        return renderBackground();
      }
      // 別のタブがもう送り始めた（manual でない）: 古いボタンで状態を書き換えない（送っている最中を「保存待ち」に戻さない）
      if (!(e.state === 'retry' || e.state === 'unconfirmed') || !(e.manual || queueStalled[e.id])) {
        paintQueue();
        return renderBackground();
      }
      e.manual = false;
      e.tries = 0;
      e.nextAt = 0;
      e.state = e.state === 'unconfirmed' ? 'unconfirmed' : 'queued';
      queueSave(e);
      pumpQueue();
      renderBackground();
    }

    if (queueStore) {
      win.addEventListener('online', pumpQueue);
      // 別のタブで保存された・入力された: 表示を合わせる（保存済みになった結果はサーバーの内容を読み直す）
      win.addEventListener('storage', function (ev) {
        if (!ev.key || ev.key.indexOf(QUEUE_PREFIX) !== 0) return;
        var parse = function (v) {
          try {
            return JSON.parse(v || 'null');
          } catch (e) {
            return null;
          }
        };
        var entry = parse(ev.newValue) || parse(ev.oldValue);
        if (entry && !queueHere(entry)) return; // 別の配置の保存待ち
        var here = !!(entry && state.detail && entry.eventId === state.detail.event.id);
        // この大会の試合結果が変わる: 出ていた進出の確認は使わせない（確認した内容と違う進出にしない）
        if (here) invalidateAdvPreview();
        // 別のタブが、結果の分からなかった保存待ちを取り消した: このタブでも読み直すまでその試合を入力させない
        var newer = parse(ev.newValue);
        if (newer && (newer.state === 'discarded' || queueIsProblem(newer))) noteQueueTrouble(newer);
        if (newer && newer.state === 'discarded' && newer.unsure && newer.matchId) holdUnsure(newer.matchId);
        var savedByPeer = false;
        if (!ev.newValue) {
          var gone = parse(ev.oldValue);
          // 別のタブが送って保存できた（取り消しは 'discarded' の印のあとに消える）
          if (gone && gone.state !== 'discarded' && gone.payload) {
            queueSavedEpoch++;
            queueNoteSaved(gone);
            savedByPeer = here;
          }
          // 保存できた分は、サーバーの内容を読み直してから描く（先に古い内容で描くと、保存後の版で入力しかけた欄を古い版として消してしまう）
          if (savedByPeer) {
            if (reloadTimer) clearTimeout(reloadTimer);
            reloadTimer = null;
            if (!state.busy) loadDetail(state.eventId, true);
          } else if (here) scheduleDetailReload();
        }
        paintQueue();
        if (state.detail && state.tab === 'matches' && !savedByPeer) renderBackground();
        pumpQueue();
      });
    }

    var reloadTimer = null;
    function scheduleDetailReload() {
      if (reloadTimer) clearTimeout(reloadTimer);
      reloadTimer = setTimeout(function () {
        reloadTimer = null;
        if (state.eventId && !state.busy) loadDetail(state.eventId, true);
      }, 800);
    }

    /* ---------- 下書きと保存状態（S1） ----------
       設定の欄（section）ごとに「サーバーの確定値（baseValues・baseRev）」と「編集中の下書き（values）」を分けて持つ。
       画面を描き直しても・別の欄を保存しても・読み込み直しても、下書きは消さない。
       キーは 操作している人（actor）× 大会 × 欄 × 対象。別の人の下書きは表示しない。
       試合結果（state.drafts）・出場者の並び（state.entrantDraft）・次期の配置（state.ui.seasonDraft）の下書きとは別に持つ。
       同じタブの再読み込み用に sessionStorage へ写す（パスワード・管理者の鍵・ログインの情報・復元ファイルの中身は入れない） */

    var DRAFT_STORE_KEY = 'tpoc-drafts:v1';
    var draftMem = {}; // { key: 下書き }。保存していない変更がある欄・結果を確認できていない欄だけ
    var savedMarks = {}; // この画面を開いてから保存できた欄（「保存済み」の表示用）
    var sectionPainters = []; // 今の画面に出ている欄の表示を更新する関数（描き直しのたびに作り直す）
    var persistTimer = null;

    function cloneValue(v) {
      return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
    }

    /** 入力値の比較用: 文字列は前後の空白と改行コードの違いを無視し、数と数字の文字列は同じとみなす。空の項目は「なし」と同じ */
    function normValue(v) {
      if (v === null || v === undefined) return '';
      if (typeof v === 'string') return v.replace(/\r\n?/g, '\n').trim();
      if (typeof v === 'number') return String(v);
      if (Array.isArray(v)) return v.map(normValue);
      if (typeof v === 'object') {
        var o = {};
        Object.keys(v)
          .sort()
          .forEach(function (k) {
            var n = normValue(v[k]);
            if (n !== '') o[k] = n;
          });
        return o;
      }
      return v;
    }

    function sameValue(a, b) {
      return JSON.stringify(normValue(a)) === JSON.stringify(normValue(b));
    }

    /** 今この画面を操作している人。下書き・画面用の記憶を分ける単位（ログインしていなければ空） */
    function actorKey() {
      if (state.route.mode === 'admin') return state.adminKey ? 'admin' : '';
      if (state.route.mode === 'event' && staffLogin(state.route.eventId)) return 'staff:' + state.route.eventId;
      if (state.google) return 'g:' + (String(state.google.email || '').toLowerCase() || 'session-' + String(state.google.session).slice(0, 12));
      return '';
    }

    /**
     * 要求を送ったログインの印（結果が分からない保存の送り直し・取り消しをこのログインに限る）。Google はアカウントごとに不変の
     * owner（メールアドレスは使い回されうる）。owner がまだないときはそのセッションの印。スタッフ・管理者は actorKey（サーバーの印と同じ単位）
     */
    function principalKey() {
      var k = actorKey();
      if (k.indexOf('g:') !== 0) return k;
      var q = queueActor();
      return q || 'g~' + String(state.google.session || '').slice(-16);
    }

    function draftKey(eventId, section, entityId) {
      return [actorKey(), eventId || 'new', section, entityId || ''].join('|');
    }

    function persistDrafts(now) {
      if (persistTimer) {
        clearTimeout(persistTimer);
        persistTimer = null;
      }
      var write = function () {
        persistTimer = null;
        var out = {};
        Object.keys(draftMem).forEach(function (key) {
          var d = draftMem[key];
          out[key] = { actor: d.actor, eventId: d.eventId, section: d.section, entityId: d.entityId, values: d.values, baseValues: d.baseValues, baseRev: d.baseRev === undefined ? null : d.baseRev, pending: d.pending || null, sent: d.pending ? d.sent : null };
        });
        storageSet('sessionStorage', DRAFT_STORE_KEY, Object.keys(out).length ? JSON.stringify({ v: 1, drafts: out }) : null);
      };
      if (now) write();
      else persistTimer = setTimeout(write, 250);
    }

    (function loadDrafts() {
      var raw = null;
      try {
        raw = JSON.parse(storageGet('sessionStorage', DRAFT_STORE_KEY) || 'null');
      } catch (e) {
        raw = null;
      }
      if (!raw || raw.v !== 1 || !raw.drafts || typeof raw.drafts !== 'object') return;
      Object.keys(raw.drafts).forEach(function (key) {
        var d = raw.drafts[key];
        if (!d || typeof d !== 'object' || !d.values || !d.baseValues || typeof d.actor !== 'string' || !d.actor) return;
        var p = d.pending && typeof d.pending.action === 'string' && typeof d.pending.requestId === 'string' && d.pending.payload ? d.pending : null;
        draftMem[key] = {
          key: key,
          actor: d.actor,
          eventId: String(d.eventId || 'new'),
          section: String(d.section || ''),
          entityId: String(d.entityId || ''),
          values: d.values,
          baseValues: d.baseValues,
          baseRev: d.baseRev === null ? undefined : d.baseRev,
          pending: p,
          sent: p ? d.sent || d.values : null,
          // 送った後に再読み込みした: 保存できたか分からない。自動では送り直さず、同じ操作（同じ requestId）での確認を案内する
          saveState: p ? 'unconfirmed' : 'dirty',
          message: p ? 'ページを読み込み直す前に送った内容が保存されたか、確認できていません。' : '',
        };
      });
    })();

    win.addEventListener('pagehide', function () {
      persistDrafts(true);
    });

    function dropDraftsWhere(test) {
      Object.keys(draftMem).forEach(function (k) {
        if (test(draftMem[k])) delete draftMem[k];
      });
      persistDrafts(true);
    }

    /** この大会（作成欄は 'new'）の、保存していない変更がある欄の数 */
    function draftCount(eventId) {
      var actor = actorKey();
      return Object.keys(draftMem).filter(function (k) {
        return draftMem[k].actor === actor && draftMem[k].eventId === eventId;
      }).length;
    }

    function paintSections() {
      sectionPainters.forEach(function (f) {
        f();
      });
      var badge = doc.getElementById('draft-count');
      if (badge) {
        var n = state.eventId ? draftCount(state.eventId) : 0;
        badge.hidden = !n;
        badge.textContent = n ? '未保存 ' + n : '';
      }
    }

    function eventInfoValues(ev) {
      return { name: ev.name, dateLabel: ev.dateLabel || '', status: ev.status, isPublic: !!ev.isPublic, isFeatured: !!ev.isFeatured, notes: ev.notes || '' };
    }

    function displayValues(ev) {
      var cfg = ev.config || {};
      var rd = cfg.ruleDisplay || {};
      var str = function (v) {
        return v === null || v === undefined ? '' : String(v);
      };
      return {
        announcement: cfg.announcement ? cfg.announcement.text : '',
        category: str(rd.category),
        startScore: str(rd.startScore),
        inMode: str(rd.inMode),
        outMode: str(rd.outMode),
        bull: str(rd.bull),
        roundLimit: rd.roundLimit ? String(rd.roundLimit) : '',
        ruleNote: rd.note || '',
        pubAffiliation: !!(cfg.publicFields && cfg.publicFields.affiliation),
        pubRating: !!(cfg.publicFields && cfg.publicFields.rating),
        autoFinish: !!cfg.autoFinish,
        timezone: cfg.timezone || 'Asia/Tokyo',
      };
    }

    /** 段階の設定の入力値（「形式」タブの 1 段階ぶん）。サーバーの確定値から作る */
    function stageRaw(st) {
      var cfg = st.config || {};
      var type = st.type;
      var group = type === 'round_robin' || type === 'league' || type === 'swiss';
      var str = function (v) {
        return v === null || v === undefined ? '' : String(v);
      };
      var v = { name: st.name, rule: { format: st.rule.format || 'legs', bestOf: st.rule.bestOf, setBestOf: st.rule.setBestOf || 5, provisional: st.ruleProvisional !== false } };
      if (type === 'round_robin' || type === 'league') {
        v.cycles = cfg.cycles === 2 ? '2' : '1';
        if (st.feeds && st.feeds.length) v.distribution = cfg.distribution === 'rank' ? 'rank' : 'snake';
      }
      if (group) {
        v.tiebreakers = (cfg.tiebreakers || []).slice();
        v.usePoints = !!cfg.points;
        v.pWin = str(cfg.points ? cfg.points.win : 2);
        v.pDraw = str(cfg.points ? cfg.points.draw : 1);
        v.pLoss = str(cfg.points ? cfg.points.loss : 0);
        v.walkoverLegs = cfg.walkoverLegs === 'award' ? 'award' : 'exclude';
        v.labelsText = Object.keys(cfg.roundLabels || {})
          .map(function (k) {
            return k + ': ' + cfg.roundLabels[k];
          })
          .join('\n');
      }
      if (type === 'swiss') {
        v.rounds = str(cfg.rounds);
        v.firstRound = cfg.firstRound === 'random' ? 'random' : 'seed';
        v.byePoints = str(cfg.byePoints);
      }
      if (group || type === 'series') {
        v.advancement = (cfg.advancement || []).map(function (r) {
          return { fromRank: r.fromRank, toRank: r.toRank, targetStageId: r.targetStageId };
        });
      }
      if (type === 'series') {
        v.nights = str(cfg.nights);
        v.nightPointsText = (cfg.nightPoints || []).join(', ');
        v.nightDraw = cfg.nightDraw === 'standing' || cfg.nightDraw === 'seed' ? cfg.nightDraw : 'random';
        v.tiebreakers = (cfg.tiebreakers || []).slice();
      }
      if (type === 'single_elimination') {
        v.thirdPlace = !!cfg.thirdPlace;
        v.drawMode = cfg.drawMode === 'redraw' ? 'redraw' : 'fixed';
        v.fixedRounds = str(cfg.fixedRounds);
        v.avoidSameGroup = !!cfg.avoidSameGroup;
        v.maxEntrants = cfg.maxEntrants ? String(cfg.maxEntrants) : '';
        v.roundBestOf = {};
        eliminationRounds(st).forEach(function (r) {
          var n = (cfg.roundBestOf || {})[String(r.round)];
          v.roundBestOf[String(r.round)] = n ? String(n) : '';
        });
      }
      if (type === 'double_elimination') v.grandFinal = cfg.grandFinal === 'single' ? 'single' : 'reset';
      return v;
    }

    /** 読み込んだ大会の確定値と、この大会の下書きを突き合わせる（読み込み・保存の応答のたび） */
    function serverSection(detail, dr) {
      if (dr.section === 'event') return { values: eventInfoValues(detail.event), rev: detail.event.rev };
      if (dr.section === 'display') return { values: displayValues(detail.event), rev: detail.event.rev };
      if (dr.section === 'stage') {
        var st = detail.stages.filter(function (s) {
          return s.id === dr.entityId;
        })[0];
        return st ? { values: stageRaw(st), rev: st.rev } : null;
      }
      return undefined;
    }

    function reconcileDrafts(detail) {
      var actor = actorKey();
      var changed = false;
      Object.keys(draftMem).forEach(function (key) {
        var dr = draftMem[key];
        if (dr.actor !== actor || dr.eventId !== detail.event.id || dr.saveState === 'saving') return;
        var sv = serverSection(detail, dr);
        if (sv === undefined) return;
        changed = true;
        if (sv === null) {
          // 対象（段階）がなくなった
          delete draftMem[key];
          return;
        }
        if (dr.pending) {
          // 結果を確認できていない送信: 版が進んでいなければまだ分からない（サーバーが処理中のこともある）。同じ操作での確認を待つ
          if (sv.rev === dr.baseRev) return;
          if (sameValue(sv.values, dr.sent)) {
            delete draftMem[key];
            savedMarks[key] = true;
            return;
          }
          dr.pending = null;
          dr.sent = null;
        }
        if (sameValue(sv.values, dr.values)) {
          // サーバーの値が下書きと同じになった（保存されていた・別の画面で同じ値にした）
          delete draftMem[key];
          savedMarks[key] = true;
          return;
        }
        if (sameValue(sv.values, dr.baseValues)) {
          // この欄はサーバー側で変わっていない（別の欄の保存で版だけ進んだ）: 下書きの基準の版を進めてよい
          dr.baseRev = sv.rev;
          if (dr.saveState === 'conflict' || dr.saveState === 'unconfirmed') dr.saveState = 'dirty';
          dr.serverValues = null;
          return;
        }
        // この欄が別の画面で変わった: 最新の値と下書きの両方を残して示す。下書きの版だけを進めて上書きはしない
        dr.serverValues = cloneValue(sv.values);
        dr.serverRev = sv.rev;
        dr.saveState = 'conflict';
        dr.message = '';
      });
      if (changed) persistDrafts(true);
    }

    /** savedEpoch: この内容を読み始めたときの queueSavedEpoch（省略時は今。保存の応答の内容は保存の後） */
    var detailVersion = 0; // 表示中の内容が置き換わるたびに増える
    function setDetail(detail, savedEpoch) {
      detailVersion++;
      // 結果の分からなかった保存待ちを取り消した後に始めた読み込み: その試合の入力を戻す
      if (savedEpoch !== undefined) {
        Object.keys(unsureHold).forEach(function (k) {
          if (savedEpoch >= unsureHold[k]) delete unsureHold[k];
        });
      }
      state.detail = detail;
      state.detailSavedEpoch = savedEpoch === undefined ? queueSavedEpoch : savedEpoch;
      state.detailAt = Date.now();
      reconcileDrafts(detail);
      rememberEventSummary(detail);
    }

    function sectionSaved(dr) {
      delete draftMem[dr.key];
      dr.pending = null;
      dr.sent = null;
      dr.saveState = 'idle';
      dr.message = '';
      savedMarks[dr.key] = true;
      persistDrafts(true);
    }

    /** サーバーが「保存しなかった」と答えた: 入力は残し、理由をその欄に出し続ける */
    function sectionFailed(dr, err) {
      dr.pending = null;
      dr.sent = null;
      dr.saveState = 'failed';
      dr.message = (err && err.message) || 'エラーが発生しました。';
      draftMem[dr.key] = dr;
      persistDrafts(true);
    }

    /** 保存できたか確認できない: 入力・送った内容・requestId を残す。元の欄から新しい要求としては送らせない */
    function sectionUnconfirmed(dr, err, sentFrom) {
      dr.saveState = 'unconfirmed';
      dr.message = (err && err.message) || '保存できたか確認できませんでした。';
      draftMem[dr.key] = dr;
      persistDrafts(true);
      toast('error', '保存できたか確認できませんでした。入力した内容は残しています。欄の案内から、同じ操作として確認できます。');
      if (viewKey() !== sentFrom) return;
      if (dr.eventId !== 'new' && state.eventId) loadDetail(state.eventId);
      else render();
    }

    function sendSection(dr, req) {
      if (state.busy) return;
      var request = api.prepare(req.action, req.payload);
      draftMem[dr.key] = dr;
      dr.sent = cloneValue(dr.values);
      // 送った内容と requestId を先に記録する（途中でページを読み込み直しても、同じ操作として確認できるように）
      dr.pending = { action: req.action, payload: req.payload, requestId: request.requestId, okMessage: typeof req.okMessage === 'string' ? req.okMessage : '' };
      dr.saveState = 'saving';
      dr.message = '';
      delete savedMarks[dr.key];
      persistDrafts(true);
      paintSections();
      runMutation(req.action, function () {
        return api.send(request, false);
      }, req.okMessage, viewKey(), dr);
    }

    /** 結果を確認できていない送信を、同じ操作（同じ requestId）として確かめる */
    function confirmSection(dr) {
      if (state.busy || !dr.pending) return;
      var p = dr.pending;
      var request = api.prepare(p.action, p.payload, p.requestId);
      dr.saveState = 'saving';
      paintSections();
      runMutation(p.action, function () {
        return api.send(request, true);
      }, p.okMessage || '保存しました。', viewKey(), dr);
    }

    function displayDraftValue(v) {
      if (v === true) return 'オン';
      if (v === false) return 'オフ';
      if (v === null || v === undefined || v === '') return '（空欄）';
      if (typeof v === 'object') return JSON.stringify(v);
      return String(v);
    }

    /**
     * 設定の 1 つの欄（section）を開く。下書きがあればその値、なければサーバーの確定値（opts.base）で入力欄を作る。
     * opts: { eventId, section, entityId, base, baseRev, saveLabel, labels: { 項目: 表示名 }, format(key, value) → 表示用の文字列 }
     * 使い方: sec.values で入力欄を作る → sec.wire(read, build) → sec.fieldset（入力欄の枠）・sec.footer()（状態・保存・取消）を置く
     */
    function openSection(opts) {
      var key = draftKey(opts.eventId, opts.section, opts.entityId);
      var dr = draftMem[key];
      if (!dr) {
        dr = { key: key, actor: actorKey(), eventId: opts.eventId || 'new', section: opts.section, entityId: opts.entityId || '', values: cloneValue(opts.base), baseValues: cloneValue(opts.base), baseRev: opts.baseRev, saveState: 'idle', message: '', pending: null, sent: null };
      } else {
        // 後から増えた項目は確定値で補う（下書きにある値は変えない）
        Object.keys(opts.base).forEach(function (k) {
          if (dr.values[k] === undefined) dr.values[k] = cloneValue(opts.base[k]);
          if (dr.baseValues[k] === undefined) dr.baseValues[k] = cloneValue(opts.base[k]);
        });
      }
      var read = null;
      var build = null;
      var idBase = 'sec-' + (opts.section + '-' + (opts.entityId || opts.eventId || 'new')).replace(/[^A-Za-z0-9_-]/g, '');
      var fieldset = el('fieldset', { className: 'section-fields', 'aria-describedby': idBase + '-state' });
      var status = el('p', { className: 'save-state', id: idBase + '-state', role: 'status', 'aria-live': 'polite' });
      var extra = el('div', { className: 'save-extra' });
      var save = el('button', { className: 'btn btn--primary', type: 'submit', 'data-mut': true, id: idBase + '-save', text: opts.saveLabel || '保存' });
      var cancel = el('button', { className: 'btn btn--ghost', type: 'button', id: idBase + '-cancel', text: '変更を取り消す' });
      var locked = function () {
        return dr.saveState === 'saving' || !!dr.pending;
      };
      var isDirty = function () {
        return !sameValue(dr.values, dr.baseValues);
      };
      var discard = function () {
        delete draftMem[key];
        delete savedMarks[key];
        persistDrafts(true);
        render();
      };
      var paint = function () {
        var st = dr.saveState;
        var dirty = isDirty();
        var kind = st === 'saving' ? 'saving' : dr.pending ? 'unconfirmed' : st === 'conflict' ? 'conflict' : st === 'failed' && dirty ? 'failed' : dirty ? 'dirty' : savedMarks[key] === 'unpublished' ? 'unpublished' : savedMarks[key] ? 'saved' : 'idle';
        fieldset.disabled = locked();
        status.className = 'save-state save-state--' + kind;
        status.textContent = {
          saving: '保存中…',
          unconfirmed: '保存できたか確認できていません',
          conflict: '別の画面で更新されました。最新の内容と下書きを確認してください',
          failed: '保存されませんでした（入力は残しています）: ' + dr.message,
          dirty: '未保存の変更',
          saved: '保存済み',
          unpublished: '保存済み。ただし閲覧ページへの反映に失敗しました（「進行状況」の「公開データを再生成」でやり直せます）',
          idle: '',
        }[kind];
        var canSave = dirty && kind !== 'saving' && kind !== 'unconfirmed' && kind !== 'conflict';
        save.setAttribute('data-locked', canSave ? '0' : '1');
        save.disabled = state.busy || !canSave;
        cancel.hidden = !(dirty && (kind === 'dirty' || kind === 'failed'));
        extra.textContent = '';
        if (kind === 'unconfirmed') {
          extra.appendChild(el('p', { className: 'small', text: dr.message + ' 入力欄は、結果が分かるまで変更できません。「同じ操作として確認する」は前の送信と同じ操作として送るので、二重には保存されません。' }));
          extra.appendChild(
            el('div', { className: 'btn-row' }, [
              el('button', { className: 'btn btn--primary', type: 'button', 'data-mut': true, text: '同じ操作として確認する', onClick: function () { confirmSection(dr); } }),
              dr.eventId !== 'new' ? el('button', { className: 'btn', type: 'button', text: '最新の状態を読み込む', onClick: function () { reloadCurrent(); } }) : null,
              dr.eventId === 'new' ? confirmButton('下書きを破棄する', '本当に破棄（作成済みかは一覧で確認）', discard) : null,
            ])
          );
        } else if (kind === 'conflict') {
          var sv = dr.serverValues || {};
          var keys = Object.keys(dr.values).filter(function (k) {
            return !sameValue(dr.values[k], sv[k]);
          });
          var fmt = function (k, v) {
            return opts.format ? opts.format(k, v) : displayDraftValue(v);
          };
          extra.appendChild(
            el('ul', { className: 'plain-list conflict-list' }, keys.map(function (k) {
              return el('li', { text: ((opts.labels || {})[k] || k) + ' — 最新: ' + fmt(k, sv[k]) + ' ／ 下書き: ' + fmt(k, dr.values[k]) });
            }))
          );
          extra.appendChild(
            el('div', { className: 'btn-row' }, [
              el('button', { className: 'btn', type: 'button', text: '最新の内容を使う（下書きを破棄）', onClick: discard }),
              el('button', {
                className: 'btn',
                type: 'button',
                text: '下書きを残して編集を続ける',
                onClick: function () {
                  // 最新の値を確かめたうえで、下書きを最新の版の上の変更として扱う（保存は、あらためて保存ボタンを押したときだけ）
                  dr.baseValues = cloneValue(dr.serverValues);
                  dr.baseRev = dr.serverRev;
                  dr.serverValues = null;
                  dr.saveState = 'dirty';
                  persistDrafts(true);
                  render();
                },
              }),
            ])
          );
        }
      };
      var touch = function () {
        if (locked() || !read) return;
        dr.values = read();
        sec.values = dr.values;
        delete savedMarks[key];
        if (isDirty()) {
          draftMem[key] = dr;
          if (dr.saveState !== 'conflict') dr.saveState = 'dirty';
        } else if (dr.saveState !== 'conflict') {
          delete draftMem[key];
          dr.saveState = 'idle';
        }
        dr.message = '';
        persistDrafts(false);
        paintSections();
      };
      fieldset.addEventListener('input', touch);
      fieldset.addEventListener('change', touch);
      cancel.addEventListener('click', discard);
      sectionPainters.push(paint);
      var sec = {
        draft: dr,
        values: dr.values,
        fieldset: fieldset,
        status: status,
        extra: extra,
        save: save,
        cancel: cancel,
        touch: touch,
        paint: paint,
        /** read() → 今の入力値。build(values, draft) → { action, payload, okMessage }（送れないときは null） */
        wire: function (readFn, buildFn) {
          read = readFn;
          build = buildFn;
          paint();
        },
        submit: function (e) {
          if (e) e.preventDefault();
          if (state.busy || locked() || dr.saveState === 'conflict' || !read) return;
          dr.values = read();
          sec.values = dr.values;
          if (!isDirty()) return paint();
          var req = build(dr.values, dr);
          if (req) sendSection(dr, req);
        },
        footer: function () {
          return el('div', { className: 'save-footer' }, [status, extra, el('div', { className: 'btn-row' }, [save, cancel])]);
        },
      };
      return sec;
    }

    /* ---------- ログイン ---------- */

    var gis = { initialized: false, waiting: [] };

    /** Google Identity Services（accounts.google.com/gsi/client）が読み込まれるのを待つ */
    function whenGoogleReady(done, fail) {
      var started = Date.now();
      (function poll() {
        var id = win.google && win.google.accounts && win.google.accounts.id;
        if (id)
          return whenGoogleStyleReady(function () {
            done(id);
          });
        if (Date.now() - started > 15000) return fail();
        setTimeout(poll, 100);
      })();
    }

    /**
     * Google のボタン用のスタイル（accounts.google.com/gsi/style）を読み込み終えてから cb を呼ぶ。
     * renderButton はスタイルより先に下書きのボタンを描くため、読み込み前だと大きな G のロゴが一瞬崩れて見える。
     * 読み込めない・時間がかかるとき（3 秒）は、そのまま進める（ボタンは Google 側の iframe で表示される）。
     */
    var gsiStyle = { ready: false, waiting: null };
    function whenGoogleStyleReady(cb) {
      if (gsiStyle.ready) return cb();
      if (gsiStyle.waiting) return gsiStyle.waiting.push(cb);
      gsiStyle.waiting = [cb];
      var finish = function () {
        if (gsiStyle.ready) return;
        gsiStyle.ready = true;
        gsiStyle.waiting.splice(0).forEach(function (f) {
          f();
        });
      };
      var link = doc.querySelector('link[href^="https://accounts.google.com/gsi/style"]');
      if (link && link.sheet) return finish();
      if (!link) {
        link = doc.createElement('link');
        link.rel = 'stylesheet';
        link.href = 'https://accounts.google.com/gsi/style';
        doc.head.appendChild(link);
      }
      link.addEventListener('load', finish);
      link.addEventListener('error', finish);
      setTimeout(finish, 3000);
    }

    /** Google のログインボタンを置く。押して選んだアカウントの ID トークンをサーバーで確かめ、セッションを受け取る */
    function googleButton() {
      var box = el('div', { className: 'gsi-button' });
      var note = el('p', { className: 'muted small', text: 'Google のログインボタンを読み込んでいます…' });
      var wrap = el('div', { className: 'gsi' }, [box, note]);
      if (!GOOGLE_CLIENT_ID_PATTERN.test(String(config.googleClientId || ''))) {
        note.className = 'error';
        note.textContent = '設定エラー: admin/config.js の googleClientId に OAuth クライアント ID（…apps.googleusercontent.com）を設定してください。';
        return wrap;
      }
      whenGoogleReady(
        function (id) {
          if (!gis.initialized) {
            id.initialize({ client_id: config.googleClientId, callback: onGoogleCredential, auto_select: false, cancel_on_tap_outside: true });
            gis.initialized = true;
          }
          id.renderButton(box, { type: 'standard', theme: 'outline', size: 'large', text: 'signin_with', shape: 'pill', locale: 'ja' });
          note.textContent = 'ログインすると、このブラウザに 6 時間記憶します。';
        },
        function () {
          note.className = 'error';
          note.textContent = 'Google のログインボタンを読み込めませんでした。通信状態を確認し、ページを再読み込みしてください。広告ブロックやアプリ内のブラウザ（LINE など）では使えないことがあります。その場合は Chrome や Safari で開いてください。';
        }
      );
      return wrap;
    }

    function onGoogleCredential(resp) {
      var token = resp && resp.credential;
      if (!token) return;
      var claims = decodeJwtPayload(token) || {};
      setBusy(true);
      api
        .query('login', { idToken: token })
        .then(function (data) {
          // owner: サーバーが Google アカウントごとに返す保存待ちの持ち主の印（sub そのものではない）
          setGoogle({ session: data.session, email: data.email || claims.email || '', owner: data.queueOwner || '', expiresAt: data.expiresAt });
          // 別の Google アカウントの下書きは、この端末に残さない（同じアカウントの再ログインでは残す）
          var me = actorKey();
          dropDraftsWhere(function (d) {
            return d.actor.indexOf('g:') === 0 && d.actor !== me;
          });
          state.authError = '';
          state.noAccess = false;
          toast('ok', (data.email || 'Google') + ' でログインしました。');
          return loadBoot();
        })
        .catch(function (err) {
          state.authError = (err && err.message) || 'ログインできませんでした。';
          render();
        })
        .then(function () {
          setBusy(false);
        });
    }

    function staffPasswordForm(eventId) {
      var input = el('input', { type: 'password', id: 'staff-password', className: 'input', autocomplete: 'current-password', maxlength: 64 });
      return el('form', {
        className: 'row',
        onSubmit: function (e) {
          e.preventDefault();
          if (state.busy) return;
          setBusy(true);
          api
            .query('staffLogin', { eventId: eventId, password: input.value })
            .then(function (data) {
              setStaff(eventId, { session: data.session, expiresAt: data.expiresAt, owner: data.owner });
              state.authError = '';
              state.noAccess = false;
              return loadBoot();
            })
            .catch(function (err) {
              state.authError = (err && err.message) || 'ログインできませんでした。';
              render();
            })
            .then(function () {
              setBusy(false);
            });
        },
      }, [el('label', { className: 'visually-hidden', for: 'staff-password', text: '管理パスワード' }), input, el('button', { className: 'btn btn--primary', type: 'submit', 'data-mut': true, text: '開く' })]);
    }

    /**
     * ログアウト: まずこの端末のログイン（localStorage と画面の状態）を消して、この端末からは操作できなくする。
     * その後でサーバーにセッションの無効化を頼み、成功を確かめられたときだけ「サーバーでも無効にした」と伝える。
     * 通信に失敗・時間切れのときは、その旨と再試行のボタンを出す（消したセッションはこのページのメモリにだけ持つ）。
     */
    function logout() {
      var isStaff = state.route.mode === 'event' && !!staffLogin(state.route.eventId);
      var login = isStaff ? staffLogin(state.route.eventId) : state.google;
      // ログアウトした人の下書きは、この端末に残さない
      var leaving = actorKey();
      dropDraftsWhere(function (d) {
        return d.actor === leaving;
      });
      if (isStaff) setStaff(state.route.eventId, null);
      else setGoogle(null);
      try {
        if (win.google && win.google.accounts && win.google.accounts.id) win.google.accounts.id.disableAutoSelect();
      } catch (e) {
        /* Google のライブラリがなくてもログアウトできる */
      }
      state.boot = null;
      state.bootActor = '';
      state.bootStale = false;
      handoff = null;
      state.detail = null;
      state.eventId = '';
      state.noAccess = false;
      render();
      loadBoot();
      if (login && login.session) revokeOnServer([{ session: login.session, expiresAt: login.expiresAt }]);
      else toast('ok', 'ログアウトしました。');
    }

    var LOGOUT_TIMEOUT_MS = 15000;

    function revokeOnServer(items) {
      state.revoke = { items: items, running: true };
      render();
      var timeout = new Promise(function (resolve, reject) {
        setTimeout(function () {
          reject({ code: 'TIMEOUT' });
        }, LOGOUT_TIMEOUT_MS);
      });
      var calls = items.map(function (it) {
        return plainApi.query('logout', { session: it.session }).then(function (data) {
          if (!data || data.loggedOut !== true) throw { code: 'UNKNOWN' };
        });
      });
      Promise.race([Promise.all(calls), timeout])
        .then(function () {
          state.revoke = null;
          toast('ok', 'ログアウトしました（サーバーでもログインを無効にしました）。');
        })
        .catch(function () {
          state.revoke = { items: items, running: false };
        })
        .then(render);
    }

    /** サーバーでの無効化を確かめられなかったときの警告（この端末ではログアウト済み） */
    function renderRevokeNotice() {
      var r = state.revoke;
      if (!r || r.running) return null;
      var until = r.items.map(function (it) {
        return it.expiresAt || '';
      }).sort().pop();
      return el('section', { className: 'panel', role: 'alert' }, [
        el('p', { className: 'error', text: 'この端末ではログアウトしました（この端末のログイン情報は消しました）。ただし、通信できなかったため、サーバー側でログインを無効にできたかは確認できていません。' }),
        el('p', { className: 'muted small', text: 'サーバー側では' + (until ? ' 最長 ' + formatDateTime(until) + ' まで' : '期限まで') + '有効なままの可能性があります。通信できる状態で、もう一度お試しください（このページを閉じると再試行できません）。' }),
        el('div', { className: 'row' }, [
          el('button', { className: 'btn btn--primary', type: 'button', text: 'サーバーでの無効化をもう一度試す', onClick: function () { revokeOnServer(r.items); } }),
          el('button', { className: 'btn btn--ghost', type: 'button', text: '閉じる', onClick: function () { state.revoke = null; render(); } }),
        ]),
      ]);
    }

    /* 別のタブ（ポータル・運営画面）でのログイン・ログアウトを反映する（同じオリジンの localStorage） */
    win.addEventListener('storage', function (e) {
      if (e.key !== null && e.key !== 'tpoc-google' && String(e.key).indexOf('tpoc-staff:') !== 0) return;
      var before = currentAuth();
      state.google = readLogin('tpoc-google');
      state.staff = {};
      var after = currentAuth();
      if ((before && before.session) === (after && after.session)) return;
      resetView();
      render();
      loadBoot();
    });

    /* ---------- 読み込み（S3: 受け取り済みの内容を使い、画面の移動での待ちを減らす） ----------
       画面用の記憶（一覧 state.boot・開いている大会 state.detail）は、操作している人（actor）ごと。
       サーバーへの保存の元にはしない（保存は毎回サーバーが権限と版を確かめる）。ログアウト・権限のエラーで捨てる */

    var bootFlight = null; // 読み込み中の一覧（同じ人の読み込みが重なったら 1 回にまとめる）
    var detailFlight = null; // 読み込み中の大会
    var mutationEpoch = 0; // 保存のたびに進める（保存の前に始めた読み込みを、保存後の読み込みに使い回さない）
    var handoff = null; // 作成の応答で受け取った大会の内容（運営画面へ移るときに 1 回だけ使う）

    function loggedIn() {
      return !!currentAuth();
    }

    /** 同じ人（Google でログインした主催者）の一覧を読み込み済み: 画面を移るたびに一覧を読み直さなくてよい */
    function isWarm() {
      var b = state.boot;
      if (!b || !state.bootActor || state.bootActor !== actorKey()) return false;
      if (state.route.mode !== 'home' && state.route.mode !== 'event') return false;
      var st = b.storage || {};
      return !!(b.role && b.role.kind === 'google' && st.configured && st.accessible && st.initialized && !needsLink(b));
    }

    function loadBoot() {
      if (state.route.mode === 'invalid') {
        // URL が正しくない: 案内を出すだけ（サーバーには問い合わせない）
        render();
        return Promise.resolve();
      }
      if (!loggedIn() && state.route.mode !== 'home') {
        // 管理者の鍵・ログインがまだない: 入力・ログインの画面を出す（大会の存在はサーバーに問い合わせない）
        render();
        return Promise.resolve();
      }
      var actor = actorKey();
      // Google のログインはセッションごとに分ける（メールアドレスが同じ別のアカウントに、前のアカウントの応答を使わない）
      var session = function () {
        return state.google ? String(state.google.session || '') : '';
      };
      var flightKey = actor + '\n' + session();
      if (bootFlight && bootFlight.key === flightKey) return bootFlight.promise;
      var flight = { key: flightKey };
      var done = function () {
        if (bootFlight === flight) bootFlight = null;
        // 読み込み中にログインが変わった: 前の人の一覧で今の画面を書き換えない
        return actorKey() + '\n' + session() === flightKey;
      };
      flight.promise = api
        .query('bootstrap')
        .then(function (data) {
          if (!done()) return;
          if (needsLink(data)) return linkAccount().then(loadBoot);
          var refreshed = !!state.boot && state.bootActor === actor;
          // この版より前のログイン（保存待ちの持ち主の印がない）: サーバーが返した印を足す
          var owner = data.role && data.role.kind === 'google' ? data.role.queueOwner : '';
          if (owner && state.google && state.google.owner !== owner) setGoogle(Object.assign({}, state.google, { owner: owner }));
          state.boot = data;
          state.bootActor = actor;
          state.bootStale = false;
          state.authError = '';
          if (state.route.mode === 'event') return loadEventFirst(state.route.eventId);
          // 手元の一覧の読み直しが、作成画面などへ移った後に届いた: 入力中の画面は描き直さない（日本語入力の変換を妨げない）
          if (refreshed && state.route.mode === 'home' && homeView() !== 'list') return;
          render();
        })
        .catch(function (err) {
          if (!done()) return;
          if (err && AUTH_ERRORS[err.code]) return handleError(err);
          if (state.boot && state.bootStale) {
            // 前回取得した一覧は残す（取得できなかったことを知らせる）
            state.bootStale = false;
            toast('error', '一覧を更新できませんでした（' + ((err && err.message) || '通信エラー') + '）。前回取得した一覧を表示しています。');
            render();
            return;
          }
          showLoadFailure(err, loadBoot);
        });
      bootFlight = flight;
      return flight.promise;
    }

    /** 最初の読み込みに失敗した・応答がなかったとき: 待ち続けずに理由と「再読み込み」を出す（監査 PR-05） */
    function showLoadFailure(err, retry) {
      root.textContent = '';
      root.appendChild(el('p', { className: 'panel error', text: (err && err.message) || '読み込みに失敗しました。' }));
      root.appendChild(el('button', { className: 'btn', type: 'button', text: '再読み込み', onClick: function () {
        root.textContent = '';
        root.appendChild(el('p', { className: 'panel', text: '読み込み中…' }));
        retry();
      } }));
    }

    /**
     * v0.9: 以前の大会・共同主催者の招待を、ログインした Google アカウントに紐付ける（サーバーが条件を判定する）。
     * 紐付けられるものがあるときだけ、同じセッションで 1 回だけ呼ぶ
     */
    var linkedSessions = {};
    function needsLink(boot) {
      var auth = currentAuth();
      var link = boot && boot.role && boot.role.kind === 'google' ? boot.role.link : null;
      return !!(link && link.available > 0 && auth && auth.session && !linkedSessions[auth.session]);
    }
    function linkAccount() {
      linkedSessions[currentAuth().session] = true;
      return api
        .mutate('linkAccount', {})
        .then(function (res) {
          var n = res && res.linked ? res.linked.owner + res.linked.collaborator : 0;
          if (n) toast('ok', 'このアカウントに ' + n + ' 件の大会（主催・共同主催）を紐付けました。');
        })
        .catch(function (err) {
          if (err && AUTH_ERRORS[err.code]) throw err;
          // 紐付けに失敗しても画面は開く（次にログインしたときにやり直す）
          toast('error', '大会の紐付けに失敗しました（' + ((err && err.message) || '通信エラー') + '）。時間をおいてページを再読み込みしてください。');
        });
    }

    /** 大会の内容を読む。同じ人・同じ大会の読み込みが重なったら 1 回にまとめる（保存をまたいでは使い回さない） */
    function fetchDetail(eventId) {
      var key = actorKey() + '|' + eventId;
      // 使い回すのは、保存待ちの保存をまたがないときだけ（読み始めた時点を表示の内容に付けるため）
      if (detailFlight && detailFlight.key === key && detailFlight.epoch === mutationEpoch && detailFlight.savedAt === queueSavedEpoch) return detailFlight.promise;
      var flight = { key: key, epoch: mutationEpoch, savedAt: queueSavedEpoch };
      var clear = function () {
        if (detailFlight === flight) detailFlight = null;
      };
      flight.promise = api.query('eventDetail', { eventId: eventId }).then(
        function (detail) {
          clear();
          return detail;
        },
        function (err) {
          clear();
          throw err;
        }
      );
      detailFlight = flight;
      return flight.promise;
    }

    var detailSeq = 0;

    /** 応答が届いたとき、送ったときと同じ大会・同じ人の画面のままか（別の大会へ移った後の遅い応答で画面を戻さない） */
    function stillOn(eventId, actor, seq) {
      var current = state.route.mode === 'event' ? state.route.eventId : state.eventId;
      return seq === detailSeq && current === eventId && actorKey() === actor;
    }

    /** 大会の運営画面を開く（ログインしているが権限がない場合は、管理パスワードの入力を案内する） */
    function loadEventFirst(eventId) {
      var seq = ++detailSeq;
      var actor = actorKey();
      state.eventId = eventId;
      var epoch = mutationEpoch;
      var savedAt = queueSavedEpoch;
      return fetchDetail(eventId)
        .then(function (detail) {
          if (!stillOn(eventId, actor, seq)) return;
          setDetail(detail, savedAt);
          state.noAccess = false;
          state.editing = {};
          render();
          // 読み込みの間に保存待ちの保存が済んだ: この内容は保存より前かもしれないので読み直す
          if (epoch !== mutationEpoch) loadDetail(eventId, true);
        })
        .catch(function (err) {
          if (!stillOn(eventId, actor, seq)) return;
          if (err && err.code === 'NOT_FOUND') {
            state.noAccess = true;
            state.detail = null;
            forgetEventSummary(eventId);
            render();
            return;
          }
          if (err && !AUTH_ERRORS[err.code] && !state.detail) {
            return showLoadFailure(err, function () {
              return loadEventFirst(eventId);
            });
          }
          handleError(err);
        });
    }

    /** background: 保存待ちの処理など、利用者の操作でない読み直し（入力中の欄・訂正中の試合をそのまま残す） */
    function loadDetail(eventId, background) {
      var seq = ++detailSeq;
      var actor = actorKey();
      var epoch = mutationEpoch;
      var savedAt = queueSavedEpoch;
      state.detailRefreshing = true;
      /** 読み込みを始めた後に保存が走った: この応答は保存より前の内容かもしれないので使わない（保存の応答の内容を残す） */
      var outdated = function () {
        if (epoch === mutationEpoch) return false;
        if (stillOn(eventId, actor, seq)) {
          state.detailRefreshing = false;
          // まだ何も表示していない（管理者が大会を開いた直後）: 捨てたままにせず読み直す
          if (!state.detail) {
            loadDetail(eventId, background);
            return true;
          }
          if (!state.busy) {
            if (background) renderBackground();
            else render();
          }
        }
        return true;
      };
      return fetchDetail(eventId)
        .then(function (detail) {
          if (outdated()) return;
          // 読み込み中に別の大会へ移った・より新しい読み込みがあった: 古い応答で画面を戻さない（監査 PR-05）
          if (!stillOn(eventId, actor, seq)) return;
          state.detailRefreshing = false;
          setDetail(detail, savedAt);
          state.eventId = eventId;
          if (background) renderBackground();
          else {
            state.editing = {};
            render();
          }
        })
        .catch(function (err) {
          if (outdated()) return;
          if (!stillOn(eventId, actor, seq)) return;
          state.detailRefreshing = false;
          // まだ何も表示していない大会の読み込みが失敗した: 待ち続けずに「再読み込み」を出す。表示中の内容は残して知らせるだけ
          if (err && !AUTH_ERRORS[err.code] && !state.detail) {
            return showLoadFailure(err, function () {
              return loadDetail(eventId);
            });
          }
          if (state.detail) {
            if (background) renderBackground();
            else render();
          }
          return handleError(err);
        });
    }

    /** 一覧の記憶（state.boot.events）に、開いた・保存した大会の今の内容を写す（次に一覧へ戻ったときにすぐ見せる分。戻ったら読み直す） */
    function rememberEventSummary(d) {
      var b = state.boot;
      if (!b || !b.events || state.bootActor !== actorKey() || !d || !d.event) return;
      var ev = d.event;
      var prev = b.events.filter(function (x) {
        return x.id === ev.id;
      })[0];
      var next = {
        id: ev.id,
        name: ev.name,
        dateLabel: ev.dateLabel,
        status: ev.status,
        isPublic: ev.isPublic,
        isFeatured: ev.isFeatured,
        isSample: prev ? prev.isSample : !!ev.isSample,
        playerCount: d.players ? d.players.length : prev ? prev.playerCount : 0,
        matchCount: d.progress ? d.progress.total : prev ? prev.matchCount : 0,
        finalCount: d.progress ? d.progress.final : prev ? prev.finalCount : 0,
        updatedAt: new Date().toISOString(),
        staffPasswordSet: ev.staffPasswordSet,
        role: ev.role,
      };
      if (prev) {
        // 開いただけでは並び（更新の新しい順）を変えない
        var changed = ['name', 'dateLabel', 'status', 'isPublic', 'isFeatured', 'playerCount', 'matchCount', 'finalCount'].some(function (k) {
          return prev[k] !== next[k];
        });
        if (!changed) next.updatedAt = prev.updatedAt;
        Object.keys(next).forEach(function (k) {
          if (next[k] !== undefined) prev[k] = next[k];
        });
      } else {
        b.events.unshift(next);
      }
    }

    function forgetEventSummary(eventId) {
      var b = state.boot;
      if (!b || !b.events) return;
      b.events = b.events.filter(function (x) {
        return x.id !== eventId;
      });
    }

    /** 保存待ちは開いている大会の分だけ送る: 保存待ちを残して大会を離れるときに知らせる */
    function noteLeaving(nextEventId) {
      if (!state.eventId || state.eventId === nextEventId) return;
      var n = queueFor(state.eventId).length;
      if (n) toast('error', '保存待ち・保存できていない試合結果が ' + n + ' 件あります。この端末に残しており、この大会を開くと続きを送ります。');
    }

    /** 管理者はその場で開く（URL は #admin のまま）。主催者はその大会の運営画面の URL へ */
    function openEvent(eventId) {
      if (state.route.mode !== 'admin') {
        goTo('#e=' + encodeURIComponent(eventId));
        return;
      }
      noteLeaving(eventId);
      state.tab = 'progress';
      state.detail = null;
      state.eventId = eventId;
      render();
      loadDetail(eventId);
    }

    function goHome() {
      if (state.route.mode !== 'admin') {
        goTo('');
        return;
      }
      noteLeaving('');
      state.eventId = '';
      state.detail = null;
      state.ui.adminView = 'list';
      state.bootStale = !!state.boot;
      render();
      loadBoot();
    }

    function goTo(hash) {
      var same = win.location.hash === hash || (!hash && !win.location.hash);
      if (!same && hash) {
        // hashchange で applyRoute が呼ばれる
        win.location.hash = hash;
        return;
      }
      if (!same) win.history.pushState(null, '', win.location.pathname + win.location.search);
      applyRoute(parseHash(hash));
    }

    function resetView() {
      state.boot = null;
      state.bootActor = '';
      state.bootStale = false;
      state.detail = null;
      state.eventId = '';
      state.noAccess = false;
      state.authError = '';
      state.tab = 'progress';
      state.ui.moreOpen = false;
      savedMarks = {};
      detailSeq++;
    }

    /**
     * 画面を移る。同じ人の一覧を読み込み済みなら、一覧を読み直さずに移る:
     *   一覧 → 大会   … 大会の内容だけを読む（権限はその読み込みでサーバーが確かめる）
     *   作成 → 大会   … 作成の応答で受け取った内容をそのまま使う（追加の読み込みなし）
     *   大会 → 一覧   … 手元の一覧をすぐに出し、裏で 1 回読み直す
     * ログイン前・ログインが変わった・管理者・スタッフ・紐付けが必要なときは、従来どおり一覧から確かめ直す
     */
    function applyRoute(route) {
      noteLeaving(route.mode === 'event' ? route.eventId : '');
      state.route = route;
      var take = handoff;
      handoff = null;
      if (!isWarm()) {
        resetView();
        render();
        loadBoot();
        return;
      }
      detailSeq++;
      state.noAccess = false;
      state.authError = '';
      state.tab = 'progress';
      state.ui.moreOpen = false;
      state.detailRefreshing = false;
      savedMarks = {};
      if (route.mode === 'event') {
        state.eventId = route.eventId;
        state.editing = {};
        if (take && take.eventId === route.eventId && take.actor === actorKey()) {
          setDetail(take.detail);
          render();
          return;
        }
        state.detail = null;
        render();
        loadEventFirst(route.eventId);
        return;
      }
      state.eventId = '';
      state.detail = null;
      var list = homeView() === 'list';
      state.bootStale = list;
      render();
      if (list) loadBoot();
    }

    win.addEventListener('hashchange', function () {
      applyRoute(parseHash(win.location.hash));
    });

    /* ページに戻ってきたとき（別のタブ・アプリから）: 一覧を表示中なら読み直す。入力中の画面は書き換えない */
    doc.addEventListener('visibilitychange', function () {
      if (doc.visibilityState !== 'visible' || state.busy || state.eventId || !isWarm() || homeView() !== 'list') return;
      state.bootStale = true;
      loadBoot();
    });

    /* ---------- 描画 ---------- */

    var KEEP_MATCH = '[id^="sp-"],[id^="sch-"]';
    var KEEP_ALL = 'input,select,textarea';
    var renderKeepAll = false;

    /**
     * 描き直しの前後で同じ欄を見つける印: id。id のない欄は、欄の名前（aria-label・placeholder・囲む label の文字）と
     * 同じ名前の欄の中の順番（名前のない欄は残さない）。count は名前ごとの欄の数
     */
    function controlKeys(nodes) {
      var count = {};
      var keys = nodes.map(function (n) {
        if (n.id) return n.id;
        var lab = n.closest ? n.closest('label') : null;
        var name = n.getAttribute('aria-label') || n.getAttribute('placeholder') || (lab ? lab.textContent : '');
        if (!name) return '';
        var k = '~' + n.tagName + '|' + (n.type || '') + '|' + name;
        count[k] = (count[k] || 0) + 1;
        return k + '|' + count[k];
      });
      return { keys: keys, count: count };
    }

    function controlValue(n) {
      if (n.type === 'file' || n.type === 'password') return null;
      return n.type === 'checkbox' || n.type === 'radio' ? (n.checked ? '1' : '0') : String(n.value);
    }

    /** 試合の欄なら、その試合の版（版が変わったら、前の版で入れた値は戻さない） */
    function controlRev(n) {
      var card = n.closest ? n.closest('.match-editor') : null;
      return card ? card.getAttribute('data-rev') || '' : '';
    }
    function controlSides(n) {
      var card = n.closest ? n.closest('.match-editor') : null;
      return card ? card.getAttribute('data-sides') || '' : '';
    }

    /** 利用者の操作でない描き直し（保存待ちの応答・別のタブの変更）: 入力中の欄を全部残す */
    function renderBackground() {
      renderKeepAll = true;
      render();
    }

    function render() {
      // 描き直しで入力中の欄のフォーカスが外れないよう、入力中の欄は描き直し後に戻す（ふつうの描き直しは id のある欄だけ）
      var focused = doc.activeElement && root.contains(doc.activeElement) ? doc.activeElement : null;
      var active = focused && focused.id ? focused.id : '';
      var caret = null;
      try {
        if (focused && typeof focused.selectionStart === 'number') caret = [focused.selectionStart, focused.selectionEnd];
      } catch (e) {
        caret = null;
      }
      var scrollY = win.pageYOffset || 0;
      // 入力中の値は、描き直しても残す（後から届いた保存の応答などで消さない）。描き直した後の元の値が前と同じとき
      // （サーバーの値が変わっていない。試合の欄はその試合の版も同じ）だけ戻す。
      // ふつうの描き直しでは下書きを持たない試合の欄（特殊な結果・予定）だけ、保存待ちなどの描き直しでは全部の欄
      var keepAll = renderKeepAll;
      renderKeepAll = false;
      var kept = {};
      var beforeNodes = Array.prototype.slice.call(root.querySelectorAll(keepAll ? KEEP_ALL : KEEP_MATCH));
      var before = controlKeys(beforeNodes);
      beforeNodes.forEach(function (n, i) {
        var key = before.keys[i];
        if (!key) return;
        if (keepAll && n === focused) active = key;
        var v = controlValue(n);
        if (typeof n.tpocBase === 'string' && v !== null && v !== n.tpocBase) {
          kept[key] = { value: v, base: n.tpocBase, rev: controlRev(n), sides: controlSides(n) };
          // 描き直しで戻せなかったとき（欄がなくなった・その欄のサーバーの値が変わった）に見せる名前と値。
          // 試合の欄はその試合のカード、ほかの欄（選手の編集など）は大会の画面の上（'@'）に出す（Codex 監査 B-8）。
          // 点数の欄（me-）は下書きに残るので除く。パスワードの欄は画面に出さない
          if (keepAll && (n.id || '').indexOf('me-') !== 0 && n.type !== 'password') {
            var card0 = n.closest('.match-editor');
            var lab = n.closest('label');
            kept[key].mid = card0 ? card0.getAttribute('data-match-id') : '@';
            kept[key].name = n.getAttribute('aria-label') || n.getAttribute('placeholder') || (lab ? lab.textContent : '') || '入力欄';
            if (!card0) kept[key].name += '（変更前「' + n.tpocBase + '」）';
            kept[key].shown = n.tagName === 'SELECT' && n.selectedIndex >= 0 ? n.options[n.selectedIndex].text : v;
          }
        }
      });
      renderInner();
      if (queueStore) pumpQueue();
      var afterNodes = Array.prototype.slice.call(root.querySelectorAll(KEEP_ALL));
      var after = controlKeys(afterNodes);
      var activeNode = null;
      var reviewNew = false;
      afterNodes.forEach(function (n, i) {
        var key = after.keys[i];
        // 名前で見つける欄は、同じ名前の欄の数が描き直しの前後で同じときだけ（並びが変わった欄に入れない）
        if (key && key.charAt(0) === '~' && before.count[key.replace(/\|\d+$/, '')] !== after.count[key.replace(/\|\d+$/, '')]) key = '';
        if (key && key === active) activeNode = n;
        var v = controlValue(n);
        if (v === null) return;
        var k = key ? kept[key] : null;
        // 保存待ちで止めた試合の点数の欄には戻さない（送る点数と違う値を見せない。入力しかけた値は下書きに残っている）
        if (k && n.disabled && n.id && n.id.indexOf('me-') === 0) k = null;
        // 対戦者が変わった試合の特殊な結果の欄（勝者は枠で選ぶ）には戻さない。戻せなかった入力として知らせる（Codex 監査 B-17）
        if (k && /^sp-/.test(n.id || '') && k.sides !== controlSides(n)) {
          n.tpocBase = v;
          return;
        }
        // 予定・延期・特殊な結果の欄: 別の画面で試合が変わっても（その欄のサーバーの値が同じなら）入力しかけた値を残し、確かめてもらう
        var review = !!(k && v === k.base && k.rev && controlRev(n) !== k.rev && /^(sch|sp)-/.test(n.id || ''));
        if (review) {
          var card = n.closest('.match-editor');
          var mid = card ? card.getAttribute('data-match-id') : '';
          if (mid && !state.inputReview[mid]) {
            state.inputReview[mid] = true;
            reviewNew = true;
          }
        }
        if (k) k.seen = v;
        if (k && v === k.base && (controlRev(n) === k.rev || review)) {
          k.restored = true;
          if (n.type === 'checkbox' || n.type === 'radio') n.checked = k.value === '1';
          else n.value = k.value;
          n.tpocBase = k.base;
          // 特殊な結果の種類: Leg の欄の表示を合わせる（ほかの欄のイベントは送らない。描き直しの中で描き直させない）
          if (n.tagName === 'SELECT' && n.id.indexOf('sp-') === 0) n.dispatchEvent(new win.Event('change'));
        } else n.tpocBase = v;
      });
      // 別のタブの保存などの描き直しで戻せなかった入力（欄がなくなった・サーバーの値が変わった）は、黙って捨てずに試合のカードに見せる
      Object.keys(kept).forEach(function (key) {
        var k = kept[key];
        if (!k.mid || k.restored || k.seen === k.value) return;
        (state.lostInput[k.mid] = state.lostInput[k.mid] || []).push({ actor: draftOwner(), eventId: state.detail ? state.detail.event.id : '', name: k.name, value: k.shown });
        reviewNew = true;
      });
      if (reviewNew) {
        // 確かめてもらう案内を出す（戻した値はそのまま残す）
        renderKeepAll = true;
        render();
        return;
      }
      if (win.pageYOffset !== scrollY && typeof win.scrollTo === 'function') win.scrollTo(win.pageXOffset || 0, scrollY);
      // #new: 作成欄を 1 回だけ見せる（ログイン後の最初の表示で）
      if (state.route.create && !state.createShown && state.boot && state.boot.role.kind === 'google' && !state.eventId) {
        var nameInput = doc.getElementById('new-name');
        if (nameInput) {
          state.createShown = true;
          if (nameInput.scrollIntoView) nameInput.scrollIntoView({ block: 'center' });
          nameInput.focus();
          active = '';
        }
      }
      if (active) {
        var again = activeNode || doc.getElementById(active);
        if (again && !again.disabled) {
          again.focus();
          try {
            if (caret && typeof again.setSelectionRange === 'function') again.setSelectionRange(caret[0], caret[1]);
          } catch (e) {
            /* 数値・日付などの欄は入力位置を戻せない */
          }
        }
      }
    }

    function renderInner() {
      batchUi = null;
      sectionPainters = [];
      root.textContent = '';
      renderWho();
      var revoke = renderRevokeNotice();
      if (revoke) root.appendChild(revoke);
      var mode = state.route.mode;
      if (mode === 'invalid') {
        root.appendChild(renderMessage('URL が正しくありません', 'URL が途中で切れていないか確認してください。'));
        return;
      }
      if (mode === 'admin' && !state.adminKey) {
        root.appendChild(renderAdminLogin(state.authError || ''));
        return;
      }
      if (mode === 'event' && !loggedIn()) {
        root.appendChild(renderEventLogin(state.route.eventId, state.authError || ''));
        return;
      }
      if (state.authError && mode === 'admin') {
        root.appendChild(renderAdminLogin(state.authError));
        return;
      }
      if (!state.boot) {
        root.appendChild(state.authError ? renderHomeLogin(state.authError) : el('p', { className: 'panel', text: '読み込み中…' }));
        return;
      }
      var s = state.boot.storage;
      if (!s.configured || !s.accessible || !s.initialized) {
        root.appendChild(state.boot.role.isPlatformAdmin ? renderSetup(s) : renderMessage('準備中です', s.message || '管理者の設定が終わるまでお待ちください。'));
        return;
      }
      if (mode === 'event' && state.noAccess) root.appendChild(renderNoAccess(state.route.eventId));
      else if (state.eventId) root.appendChild(renderEvent());
      else if (mode === 'admin') root.appendChild(renderAdminHome());
      else if (state.boot.role.kind === 'google') root.appendChild(renderHome());
      else root.appendChild(renderHomeLogin(''));
      setBusy(state.busy);
    }

    /** 右上: 誰としてログインしているか・ログアウト */
    function renderWho() {
      var who = doc.getElementById('actor');
      if (!who) return;
      who.textContent = '';
      var mode = state.route.mode;
      var label = '';
      if (mode === 'admin') label = state.adminKey ? '管理者' : '';
      else if (mode === 'event' && staffLogin(state.route.eventId)) label = 'スタッフ（管理パスワード）';
      else if (state.google) label = state.google.email;
      if (!label) return;
      who.appendChild(el('span', { className: 'topbar__name', text: label }));
      if (mode !== 'admin') who.appendChild(el('button', { className: 'btn btn--ghost btn--small topbar__logout', type: 'button', text: 'ログアウト', onClick: logout }));
    }

    function renderMessage(title, text) {
      return el('section', { className: 'panel' }, [
        el('h2', { text: title }),
        el('p', { text: text }),
        el('p', null, [el('a', { href: '#', text: '主催者のページへ' })]),
      ]);
    }

    function renderAdminLogin(error) {
      var input = el('input', { type: 'password', id: 'admin-key', className: 'input', autocomplete: 'current-password' });
      return el('section', { className: 'panel' }, [
        el('h2', { text: '管理者' }),
        el('p', { className: 'muted', text: '運営用 Apps Script のスクリプト プロパティ ADMIN_KEY に設定した文字列を入力してください。このタブを閉じるまで記憶します。' }),
        error ? el('p', { className: 'error', text: error }) : null,
        el('form', {
          className: 'row',
          onSubmit: function (e) {
            e.preventDefault();
            state.adminKey = input.value.trim();
            storageSet('sessionStorage', 'tpoc-admin-key', state.adminKey);
            state.authError = '';
            render();
            loadBoot();
          },
        }, [el('label', { className: 'visually-hidden', for: 'admin-key', text: '管理者の鍵' }), input, el('button', { className: 'btn btn--primary', type: 'submit', text: '開く' })]),
      ]);
    }

    /** ログイン前のホーム: 主催者は Google でログイン。スタッフには大会の URL を開くよう案内する */
    function renderHomeLogin(error) {
      return el('div', { className: 'stack' }, [
        el('section', { className: 'panel' }, [
          el('h2', { text: '大会を主催する' }),
          el('p', { text: 'Google アカウントでログインすると、大会を作成し、自分が作った大会の運営画面を開けます。' }),
          error ? el('p', { className: 'error', text: error }) : null,
          googleButton(),
        ]),
        el('section', { className: 'panel' }, [
          el('h2', { text: '店舗スタッフの方' }),
          el('p', { className: 'muted', text: '主催者から教わった大会の運営画面の URL を開き、管理パスワードを入力してください。' }),
        ]),
      ]);
    }

    /** 大会の運営画面をログイン前に開いた: 主催者は Google、スタッフは管理パスワード */
    function renderEventLogin(eventId, error) {
      return el('div', { className: 'stack' }, [
        el('section', { className: 'panel' }, [
          el('h2', { text: 'この大会の運営画面を開く' }),
          state.route.legacyKey ? el('p', { className: 'notice', text: 'v0.4 までの「運営用 URL」は使えなくなりました。主催者は Google でログイン、スタッフは管理パスワードで開いてください。' }) : null,
          error ? el('p', { className: 'error', text: error }) : null,
          el('h3', { text: '店舗スタッフの方（管理パスワード）' }),
          staffPasswordForm(eventId),
          el('h3', { text: '主催者の方（大会を作った Google アカウント）' }),
          googleButton(),
        ]),
      ]);
    }

    /** ログインしているが、この大会を運営できない（他人の大会・存在しない大会） */
    function renderNoAccess(eventId) {
      return el('div', { className: 'stack' }, [
        el('section', { className: 'panel' }, [
          el('h2', { text: 'この大会を運営する権限がありません' }),
          el('p', { text: (state.google ? state.google.email + ' が作った大会ではないか、' : '') + '大会が見つかりません。店舗スタッフの方は管理パスワードを入力してください。' }),
          state.authError ? el('p', { className: 'error', text: state.authError }) : null,
          staffPasswordForm(eventId),
          el('p', null, [el('a', { href: '#', text: '自分の大会の一覧へ' })]),
        ]),
        noAccessQueue(eventId),
      ]);
    }

    /** 権限がない大会に、この人の保存待ちが端末に残っている: 取り消せるようにする（ほかの人の操作を止めたままにしない） */
    function noAccessQueue(eventId) {
      var list = queueFor(eventId);
      if (!list.length) return null;
      return el('section', { className: 'panel' }, [el('h3', { text: 'この大会の保存待ち（' + list.length + ' 件）' })].concat(list.map(function (e) {
        return queueNote(Object.assign({}, e, { manual: true, unsure: true, message: e.message || 'この大会を運営する権限がないため送れません。権限が戻れば送れます。不要なら取り消してください。' })).body;
      })));
    }

    function selectText(node) {
      var r = doc.createRange();
      r.selectNodeContents(node);
      var sel = win.getSelection();
      sel.removeAllRanges();
      sel.addRange(r);
      toast('ok', '選択しました。Ctrl+C（Mac は ⌘C）でコピーしてください。');
    }

    function renderSetup(s) {
      var panel = el('section', { className: 'panel' }, [el('h2', { text: '初期セットアップ' })]);
      if (!s.configured) {
        var input = el('input', { type: 'text', id: 'spreadsheet-id', className: 'input', autocomplete: 'off', placeholder: 'https://docs.google.com/spreadsheets/d/…' });
        panel.appendChild(el('p', { text: 'データ保存用のスプレッドシート（PoC 専用の空のもの）の共有リンク、または ID を入力してください。' }));
        panel.appendChild(
          el('form', {
            className: 'row',
            onSubmit: function (e) {
              e.preventDefault();
              mutate('configureStorage', { spreadsheetId: input.value }, '保存先を設定しました。');
            },
          }, [el('label', { className: 'visually-hidden', for: 'spreadsheet-id', text: 'スプレッドシート ID' }), input, el('button', { className: 'btn btn--primary', type: 'submit', 'data-mut': true, text: '設定' })])
        );
        return panel;
      }
      if (!s.accessible) {
        panel.appendChild(el('p', { className: 'error', text: s.message }));
        return panel;
      }
      panel.appendChild(el('p', { text: '保存先: ' + s.spreadsheetName }));
      panel.appendChild(el('p', { text: '不足しているシート・列: ' + (s.missing.join('、') || 'なし') }));
      panel.appendChild(el('p', { className: 'muted', text: '初期化は何度実行しても既存データを消しません。管理対象外のデータがあるスプレッドシートでは中止します。' }));
      panel.appendChild(
        el('button', {
          className: 'btn btn--primary',
          type: 'button',
          'data-mut': true,
          text: '初期化する',
          onClick: function () {
            mutate('initializeStorage', {}, '初期化しました。');
          },
        })
      );
      return panel;
    }

    /** 作成欄の初期値（アプリの既定値。shared/formats.js の FORMAT_DEFAULTS） */
    function createDefaults() {
      var D = global.FORMAT_DEFAULTS || {};
      return {
        name: '',
        date: '',
        organizer: '',
        template: global.DEFAULT_FORMAT_ID || (FORMATS[0] && FORMATS[0].id) || 'robin',
        rule: { format: 'legs', bestOf: 5, setBestOf: 5, provisional: true },
        groups: String(D.groups || 4),
        advance: String(D.advance || 2),
        groups2: String(D.groups2 || 2),
        advance2: String(D.advance2 || 2),
        divisions: String(D.divisions || 1),
        playoff: String(D.playoff || 4),
        playoffOptional: '0',
        nights: String(D.nights || 16),
        swissRounds: String(D.swissRounds || 5),
        nightPoints: (D.nightPoints || [5, 3, 2, 0]).join(', '),
        pWin: '2',
        pDraw: '1',
        pLoss: '0',
        thirdPlace: false,
        cycles: '1',
        grandFinal: 'reset',
        expected: '16',
      };
    }

    /** 固定 Leg 数（引き分けあり）で作れる形式か。勝ち抜き戦の段階を含む形式は作成時にサーバーが拒否する */
    function fixedLegsAllowed(x) {
      if (x.template === 'robin' || x.template === 'league') return true;
      return x.template === 'swiss' && Number(x.playoffOptional) === 0;
    }

    /** 3 位決定戦を選べるか（スイス式で決勝トーナメントを行わないときは、入れる先がない） */
    function thirdPlaceAllowed(x) {
      var f = formatById(x.template);
      if (!f || f.fields.indexOf('thirdPlace') === -1) return false;
      return !(x.template === 'swiss' && Number(x.playoffOptional) === 0);
    }

    /** 作成欄の入力値を createEvent へ送る形にする。選んだ形式で使う項目だけを入れる（前に選んでいた形式の値は送らない） */
    function createPayload(x) {
      var f = formatById(x.template) || { fields: [] };
      var has = function (k) {
        return f.fields.indexOf(k) !== -1;
      };
      var p = { name: x.name, dateLabel: x.date, organizerName: x.organizer, template: x.template, rule: ruleValue(x.rule), thirdPlace: thirdPlaceAllowed(x) ? !!x.thirdPlace : false };
      if (has('groups')) p.groupCount = Number(x.groups);
      if (has('advance')) p.advanceCount = Number(x.advance);
      if (has('groups2')) p.groupCount2 = Number(x.groups2);
      if (has('advance2')) p.advanceCount2 = Number(x.advance2);
      if (has('cycles')) p.cycles = Number(x.cycles);
      if (has('divisions')) p.divisions = Number(x.divisions);
      if (has('points')) p.points = { win: Number(x.pWin), draw: Number(x.pDraw), loss: Number(x.pLoss) };
      if (has('playoff')) p.playoff = Number(x.playoff);
      else if (has('playoffOptional')) p.playoff = Number(x.playoffOptional);
      if (has('nights')) p.nights = Number(x.nights);
      if (has('nightPoints')) p.nightPoints = String(x.nightPoints).split(/[,、\s]+/).filter(Boolean).map(Number);
      if (has('swissRounds')) p.swissRounds = Number(x.swissRounds);
      if (has('grandFinal')) p.grandFinal = x.grandFinal;
      return p;
    }

    /**
     * 作成内容の図解: 段階を箱、進む人を矢印で示す（入力した組数・通過順位・人数を反映する）。
     * 戻り値 { steps: [{ name, sub, matches } | { branch: [...] }], links: [段階の間の矢印に添える文字] }
     * 試合数・人数は見積もり（estimateFormat_）の結果を使う。ここでは新しい計算をしない
     */
    function formatDiagram(x, est) {
      var st = est ? est.stages : [];
      var box = function (i, sub) {
        var s = st[i] || { name: '', matches: 0 };
        return { name: s.name, sub: sub, matches: s.matches };
      };
      var people = function (i) {
        var m = st[i] && /^(\d+) 人/.exec(String(st[i].note || ''));
        return m ? m[1] + ' 名' : '';
      };
      var id = x.template;
      var cyc = String(x.cycles) === '2' ? '・2 回総当たり' : '';
      if (id === 'robin_ko') return { steps: [box(0, x.groups + ' 組' + cyc), box(1, people(1))], links: ['各組上位 ' + x.advance + ' 名'] };
      if (id === 'robin_ab') return { steps: [box(0, x.groups + ' 組' + cyc), { branch: [box(1, people(1)), box(2, people(2))] }], links: ['上位 ' + x.advance + ' 位まで → A／残り → B'] };
      if (id === 'elimination') return { steps: [box(0, people(0))], links: [] };
      if (id === 'double_elimination') return { steps: [{ branch: [{ name: '勝者側', sub: '全員ここから' }, { name: '敗者側', sub: '1 敗した選手' }] }, { name: 'グランドファイナル', sub: x.grandFinal === 'single' ? '1 試合' : '最大 2 試合', matches: est ? est.total : 0, total: true }], links: ['各側の優勝者'] };
      if (id === 'robin') return { steps: [box(0, x.groups + ' 組' + cyc)], links: [] };
      if (id === 'league') return { steps: [box(0, x.divisions + ' ディビジョン' + cyc)], links: [] };
      if (id === 'league_playoff') return { steps: [box(0, x.divisions + ' ディビジョン' + cyc), box(1, people(1))], links: [Number(x.divisions) > 1 ? '各ディビジョンの上位' : '上位 ' + x.playoff + ' 名'] };
      if (id === 'multi_robin_ko') return { steps: [box(0, x.groups + ' 組'), box(1, x.groups2 + ' 組'), box(2, people(2))], links: ['各組上位 ' + x.advance + ' 名', '各組上位 ' + x.advance2 + ' 名'] };
      if (id === 'series_playoff') return { steps: [box(0, x.nights + ' 節・毎節の小トーナメント'), box(1, people(1))], links: ['累計ポイント上位'] };
      if (id === 'swiss') return st.length > 1 ? { steps: [box(0, x.swissRounds + ' 回戦'), box(1, people(1))], links: ['上位 ' + x.playoffOptional + ' 名'] } : { steps: [box(0, x.swissRounds + ' 回戦')], links: [] };
      return { steps: [], links: [] };
    }

    function renderFormatDiagram(model) {
      var boxNode = function (b) {
        return el('li', { className: 'flow-box' }, [
          el('span', { className: 'flow-box__name', text: b.name }),
          b.sub ? el('span', { className: 'flow-box__sub', text: b.sub }) : null,
          b.matches || b.matches === 0 ? el('span', { className: 'flow-box__count', text: (b.total ? '全 ' : '') + b.matches + ' 試合' }) : null,
        ]);
      };
      var items = [];
      // 3 段階以上は横に収まらないので、上から下へ並べる
      var stack = model.steps.length > 2;
      model.steps.forEach(function (step, i) {
        if (i > 0) items.push(el('li', { className: 'flow-link' }, [el('span', { className: 'flow-link__label', text: model.links[i - 1] || '' }), el('span', { className: 'flow-link__arrow', 'aria-hidden': 'true', text: stack ? '↓' : '→' }), el('span', { className: 'visually-hidden', text: 'が次へ進む' })]));
        items.push(step.branch ? el('li', { className: 'flow-branch' }, [el('ul', { className: 'flow-branch__list' }, step.branch.map(boxNode))]) : boxNode(step));
      });
      return el('ol', { className: 'flow-diagram' + (stack ? ' flow-diagram--stack' : ''), id: 'new-diagram', 'aria-label': '大会の進み方' }, items);
    }

    function ruleSummaryText(r) {
      var n = Number(r.bestOf);
      var text = r.format === 'fixed' ? '固定 ' + n + ' Legs（引き分けあり）' : r.format === 'sets' ? 'セット制・先に ' + legsToWin(n) + ' セット（各セット先に ' + legsToWin(Number(r.setBestOf)) + ' Leg）' : '先に ' + legsToWin(n) + ' Leg（Best of ' + n + '）';
      return text + (r.provisional ? '・暫定' : '');
    }

    /**
     * 大会の作成画面（Google でログインした主催者と管理者）。入力は下書きとして残し、確認用のまとめを同じ画面に出す。
     * 基本情報 → 形式 → 人数・進行 → 1 試合のルール → 作成内容（まとめ）→ 作成
     */
    function createForms() {
      var sec = openSection({ eventId: 'new', section: 'create', base: createDefaults(), saveLabel: 'この内容で大会を作成' });
      var v = sec.values;
      var name = el('input', { className: 'input', id: 'new-name', required: true, maxlength: 80, value: v.name });
      var date = el('input', { className: 'input', id: 'new-date', maxlength: 40, placeholder: '例: 2026/11/03', value: v.date });
      var organizer = el('input', { className: 'input', id: 'new-organizer', maxlength: 40, placeholder: '例: 〇〇ダーツ部', value: v.organizer });
      // 形式: 基本 → その他の順（shared/formats.js の並び）。新しい大会の初期選択は「予選ロビン → 決勝トーナメント」
      var radios = [];
      var choice = function (f) {
        var input = el('input', { type: 'radio', name: 'new-template', id: 'new-template-' + f.id, value: f.id, checked: f.id === v.template });
        radios.push(input);
        return el('label', { className: 'format-choice', for: 'new-template-' + f.id }, [
          input,
          el('span', { className: 'format-choice__body' }, [el('span', { className: 'format-choice__label', text: f.label }), f.flow !== f.label ? el('span', { className: 'format-choice__flow', text: f.flow }) : null]),
        ]);
      };
      var basic = FORMATS.filter(function (f) { return f.group === 'basic'; });
      var advanced = FORMATS.filter(function (f) { return f.group !== 'basic'; });
      var templateValue = function () {
        var on = radios.filter(function (r) { return r.checked; })[0];
        return on ? on.value : v.template;
      };
      var advancedChosen = advanced.some(function (f) { return f.id === v.template; });
      var moreFormats = advanced.length
        ? el('details', { className: 'details', id: 'new-format-more', open: advancedChosen || state.ui.createMoreOpen ? true : null }, [el('summary', { text: 'その他の形式（' + advanced.length + '）' }), el('div', { className: 'format-choices' }, advanced.map(choice))])
        : null;
      if (moreFormats) {
        moreFormats.addEventListener('toggle', function () {
          state.ui.createMoreOpen = moreFormats.open;
        });
      }
      var basicChoices = el('div', { className: 'format-choices', role: 'radiogroup', 'aria-label': '大会の形式' }, basic.map(choice));
      var formatInfo = el('p', { className: 'muted small', id: 'new-format-info', 'aria-live': 'polite' });
      var rule = ruleInputs('new', v.rule, { detailed: true });
      var num = function (id, value, min, max) {
        return el('input', { className: 'input input--short', id: id, type: 'number', min: min, max: max, value: String(value), inputmode: 'numeric' });
      };
      var cyclesSel = el('select', { className: 'input input--short', id: 'new-cycles' }, [el('option', { value: '1', text: '1 回', selected: String(v.cycles) !== '2' ? true : null }), el('option', { value: '2', text: '2 回', selected: String(v.cycles) === '2' ? true : null })]);
      var inputs = {
        groups: num('new-groups', v.groups, 1, 16),
        advance: num('new-advance', v.advance, 1, 16),
        groups2: num('new-groups2', v.groups2, 1, 16),
        advance2: num('new-advance2', v.advance2, 1, 16),
        divisions: num('new-divisions', v.divisions, 1, 16),
        playoff: num('new-playoff', v.playoff, 2, 64),
        playoffOptional: num('new-playoff-opt', v.playoffOptional, 0, 64),
        nights: num('new-nights', v.nights, 1, 30),
        swissRounds: num('new-swiss-rounds', v.swissRounds, 1, 15),
        nightPoints: el('input', { className: 'input', id: 'new-night-points', value: v.nightPoints, 'aria-describedby': 'new-night-points-help' }),
        pWin: num('new-p-win', v.pWin, -99, 99),
        pDraw: num('new-p-draw', v.pDraw, -99, 99),
        pLoss: num('new-p-loss', v.pLoss, -99, 99),
        thirdPlace: el('input', { type: 'checkbox', id: 'new-third', checked: !!v.thirdPlace }),
        cycles: cyclesSel,
        grandFinal: el('select', { className: 'input', id: 'new-gf' }, [
          el('option', { value: 'reset', text: '敗者側の選手が勝ったら、もう 1 試合（リセット）', selected: v.grandFinal !== 'single' ? true : null }),
          el('option', { value: 'single', text: '1 試合のみ（勝者側の選手もここで負けたら 1 敗で敗退）', selected: v.grandFinal === 'single' ? true : null }),
        ]),
      };
      var expected = num('new-expected', v.expected, 2, 128);
      var pointField = function (label, input) {
        return el('label', { className: 'field field--inline', for: input.id }, [el('span', { className: 'field__label', text: label }), input]);
      };
      var advanceLabel = el('span', { className: 'field__label', text: '各組の通過順位' });
      // 形式ごとの設定。使わない欄は隠したうえで無効にする（隠れた欄の値が送信の検査や送る内容に混ざらないように）
      var fields = {
        groups: { node: field('グループ数', inputs.groups), controls: [inputs.groups] },
        advance: { node: el('label', { className: 'field' }, [advanceLabel, inputs.advance]), controls: [inputs.advance] },
        groups2: { node: field('2 次ロビンの組の数', inputs.groups2), controls: [inputs.groups2] },
        advance2: { node: field('2 次ロビンの通過順位', inputs.advance2), controls: [inputs.advance2] },
        cycles: { node: field('総当たり', inputs.cycles), controls: [inputs.cycles] },
        divisions: { node: field('ディビジョン数', inputs.divisions), controls: [inputs.divisions] },
        points: {
          node: el('fieldset', { className: 'fieldset' }, [el('legend', { text: '勝ち点' }), el('div', { className: 'row row--tight' }, [pointField('勝ち', inputs.pWin), pointField('引き分け', inputs.pDraw), pointField('負け', inputs.pLoss)])]),
          controls: [inputs.pWin, inputs.pDraw, inputs.pLoss],
        },
        playoff: { node: field('決勝トーナメントに進む人数', inputs.playoff), controls: [inputs.playoff] },
        playoffOptional: { node: field('決勝トーナメントに進む人数（0 = 行わない）', inputs.playoffOptional), controls: [inputs.playoffOptional] },
        nights: { node: field('節の数', inputs.nights), controls: [inputs.nights] },
        nightPoints: {
          node: el('div', { className: 'field field--full' }, [
            el('label', { className: 'field__label', for: 'new-night-points', text: '各節の順位ポイント（優勝, 準優勝, 準決勝敗退 …）' }),
            inputs.nightPoints,
            el('span', { className: 'muted small', id: 'new-night-points-help', text: '到達した順位の総点です（勝った回戦の点を足し合わせません）。' }),
          ]),
          controls: [inputs.nightPoints],
        },
        swissRounds: { node: field('回戦数', inputs.swissRounds), controls: [inputs.swissRounds] },
        grandFinal: { node: el('div', { className: 'field field--full' }, [el('label', { className: 'field__label', for: 'new-gf', text: 'グランドファイナル' }), inputs.grandFinal]), controls: [inputs.grandFinal] },
        thirdPlace: { node: el('label', { className: 'check' }, [inputs.thirdPlace, ' 3 位決定戦']), controls: [inputs.thirdPlace] },
      };
      var read = function () {
        return {
          name: name.value,
          date: date.value,
          organizer: organizer.value,
          template: templateValue(),
          rule: rule.raw(),
          groups: inputs.groups.value,
          advance: inputs.advance.value,
          groups2: inputs.groups2.value,
          advance2: inputs.advance2.value,
          divisions: inputs.divisions.value,
          playoff: inputs.playoff.value,
          playoffOptional: inputs.playoffOptional.value,
          nights: inputs.nights.value,
          swissRounds: inputs.swissRounds.value,
          nightPoints: inputs.nightPoints.value,
          pWin: inputs.pWin.value,
          pDraw: inputs.pDraw.value,
          pLoss: inputs.pLoss.value,
          thirdPlace: inputs.thirdPlace.checked,
          cycles: inputs.cycles.value,
          grandFinal: inputs.grandFinal.value,
          expected: expected.value,
        };
      };
      var summary = el('dl', { className: 'summary', id: 'new-summary' });
      var estimateBox = el('div', { className: 'estimate', id: 'new-estimate', 'aria-live': 'polite' });
      var diagramBox = el('div', { className: 'flow-wrap' });
      var seasonHint = el('div', { className: 'notice season-hint', id: 'new-season-hint', hidden: true }, [
        el('p', { text: 'ディビジョンが 2 つ以上のリーグで、期ごとの昇格・降格と入替戦（「プレーオフ」と呼ばれることもあります）を行うには、期制リーグを使います。この形式で作った大会も、作成後に「期・昇降格」から期制リーグへ移行できます（リーグだけの大会に限ります）。' }),
        el('button', { className: 'btn btn--small', type: 'button', id: 'new-open-season', text: '期制リーグを作成する', onClick: function () { openHomeView('season'); } }),
      ]);
      var sync = function () {
        var x = read();
        var f = formatById(x.template);
        var has = function (k) {
          return !!f && f.fields.indexOf(k) !== -1;
        };
        formatInfo.textContent = f ? f.description : '';
        Object.keys(fields).forEach(function (k) {
          var show = k === 'thirdPlace' ? thirdPlaceAllowed(x) : has(k);
          fields[k].node.hidden = !show;
          fields[k].controls.forEach(function (c) {
            c.disabled = !show;
          });
        });
        advanceLabel.textContent = f && f.id === 'robin_ab' ? 'A トーナメントへ進む順位（残りは B へ）' : '各組の通過順位';
        rule.setFixedAllowed(fixedLegsAllowed(x));
        var est = f && typeof global.estimateFormat_ === 'function'
          ? global.estimateFormat_(f.id, {
              players: Number(x.expected),
              groups: Number(x.groups),
              advance: Number(x.advance),
              groups2: Number(x.groups2),
              advance2: Number(x.advance2),
              cycles: Number(x.cycles),
              divisions: Number(x.divisions),
              playoff: has('playoffOptional') ? Number(x.playoffOptional) : Number(x.playoff),
              nights: Number(x.nights),
              swissRounds: Number(x.swissRounds),
              thirdPlace: thirdPlaceAllowed(x) && x.thirdPlace,
              grandFinal: x.grandFinal,
            })
          : null;
        summary.textContent = '';
        var row = function (label, node) {
          summary.appendChild(el('dt', { text: label }));
          summary.appendChild(el('dd', null, [node]));
        };
        row('大会名', el('span', { className: x.name.trim() ? '' : 'muted', text: x.name.trim() || '（未入力）' }));
        if (x.date.trim()) row('開催日', el('span', { text: x.date.trim() }));
        row('大会の形式', el('span', { className: 'flow', text: f ? f.label : '' }));
        row('1 試合のルール', el('span', { text: ruleSummaryText(x.rule) }));
        row('作成時の公開設定', el('span', { text: '非公開・準備中' }));
        diagramBox.textContent = '';
        if (f) diagramBox.appendChild(renderFormatDiagram(formatDiagram(x, est)));
        // リーグ（総当たりだけ）を選んだとき: 昇格・降格・入替戦は期制リーグの機能であることを案内する
        seasonHint.hidden = !(f && f.id === 'league');
        estimateBox.textContent = '';
        if (est) {
          estimateBox.appendChild(el('p', { className: 'estimate__total', text: '予定 ' + est.total + (est.max !== est.total ? '〜' + est.max : '') + ' 試合（' + x.expected + ' 人の場合）' }));
          estimateBox.appendChild(el('ul', { className: 'plain-list' }, est.stages.map(function (st) {
            return el('li', { text: st.name + ': ' + st.matches + ' 試合' + (st.note ? '（' + st.note + '）' : '') });
          })));
          // 想定人数は見積もり専用。この人数で成り立たなくても、人数が未確定の大会として作成はできる
          est.problems.forEach(function (msg) {
            estimateBox.appendChild(el('p', { className: 'estimate__warn small', text: 'この人数では成り立ちません: ' + msg }));
          });
          est.notes.forEach(function (msg) {
            estimateBox.appendChild(el('p', { className: 'muted small', text: msg }));
          });
        }
      };
      sec.fieldset.addEventListener('input', sync);
      sec.fieldset.addEventListener('change', sync);
      var section = function (title, id, children) {
        return el('section', { className: 'panel create-section', 'aria-labelledby': id }, [el('h3', { id: id, text: title })].concat(children));
      };
      [
        section('基本情報', 'new-h-basic', [
          el('div', { className: 'form-grid' }, [field('大会名', name), field('開催日', date)]),
          el('details', { className: 'details', id: 'new-basic-details', open: v.organizer ? true : null }, [el('summary', { text: '詳細' }), field('主催者名（任意・非公開）', organizer)]),
        ]),
        section('大会の形式', 'new-h-format', [basicChoices, moreFormats, formatInfo, seasonHint]),
        section('人数・進行', 'new-h-flow', [
          el('div', { className: 'form-grid form-grid--tight' }, [
            field('想定人数（見積もり用）', expected),
            fields.groups.node,
            fields.advance.node,
            fields.groups2.node,
            fields.advance2.node,
            fields.divisions.node,
            fields.cycles.node,
            fields.swissRounds.node,
            fields.playoff.node,
            fields.playoffOptional.node,
            fields.nights.node,
            fields.nightPoints.node,
            fields.grandFinal.node,
          ]),
          fields.points.node,
          fields.thirdPlace.node,
        ]),
        section('1 試合のルール', 'new-h-rule', [rule.node]),
      ].forEach(function (n) {
        sec.fieldset.appendChild(n);
      });
      sec.fieldset.className += ' create-main';
      sec.cancel.textContent = '入力をリセット';
      sec.wire(read, function (x) {
        if (!rule.valid()) {
          rule.focus();
          toast('error', 'この形式では固定 Leg 数は使えません。Leg 制またはセット制を選び直してください。');
          return null;
        }
        return { action: 'createEvent', payload: createPayload(x), okMessage: '大会を作成しました。' };
      });
      sync();
      var aside = el('aside', { className: 'panel create-summary', 'aria-labelledby': 'new-h-summary' }, [
        el('h3', { id: 'new-h-summary', text: '作成内容' }),
        summary,
        diagramBox,
        estimateBox,
        el('p', { className: 'muted small', text: '人数は見積もり用で、保存しません。段階の追加・変更は作成後に「形式」でできます。' }),
        sec.footer(),
      ]);
      return el('form', { className: 'create-layout', id: 'create-form', onSubmit: sec.submit }, [sec.fieldset, aside]);
    }

    function samplePanel() {
      var publishSample = el('input', { type: 'checkbox', id: 'sample-publish' });
      return el('section', { className: 'panel' }, [
        el('h3', { text: '検証用サンプル' }),
        el('p', { className: 'muted', text: '動作の確認用の大会です。16 名（サンプル選手01〜16）・4 人 × 4 グループのロビン、Best of 5 Legs（暫定）。確定・進行中・未開始の試合を含みます。' }),
        el('label', { className: 'check' }, [publishSample, ' 作成後すぐ閲覧画面に公開する']),
        el('div', { className: 'btn-row' }, [
          el('button', {
            className: 'btn',
            type: 'button',
            'data-mut': true,
            text: 'サンプル大会を作成',
            onClick: function () {
              mutate('createSampleEvent', { publish: publishSample.checked }, 'サンプル大会を作成しました。');
            },
          }),
        ]),
      ]);
    }

    function formatById(id) {
      return FORMATS.filter(function (f) {
        return f.id === id;
      })[0] || null;
    }

    /**
     * 保存したファイル（JSON）から新しい大会として復元する（F21）。ファイルの中身を画面で確認してから送る。
     * 既存の大会は上書きしない。所有者は復元する人、管理パスワード・共同主催者・履歴は復元しない。
     */
    function restorePanel() {
      var file = el('input', { type: 'file', id: 'restore-file', accept: '.json,application/json' });
      var info = el('div', { className: 'stack stack--tight', 'aria-live': 'polite' });
      var mode = el('select', { className: 'input', id: 'restore-mode' }, [
        el('option', { value: 'settings', text: '設定だけ（段階・ルール・組の設定）' }),
        el('option', { value: 'full', text: '結果も（選手・組み合わせ・試合結果）' }),
      ]);
      var players = el('input', { type: 'checkbox', id: 'restore-players' });
      var nameInput = el('input', { className: 'input', id: 'restore-name', maxlength: 80 });
      var button = el('button', { className: 'btn btn--primary', type: 'button', 'data-mut': true, 'data-locked': '1', disabled: true, text: '新しい大会として復元' });
      var archive = null;
      var playersField = el('label', { className: 'check' }, [players, ' 選手も復元する']);
      mode.addEventListener('change', function () {
        playersField.hidden = mode.value === 'full';
      });
      file.addEventListener('change', function () {
        archive = null;
        info.textContent = '';
        button.setAttribute('data-locked', '1');
        button.disabled = true;
        var f = file.files && file.files[0];
        if (!f) return;
        // 送るのは各シートの行だけ（results を除く）なので、ファイル自体は大きくてもよい。送る内容の大きさは読み込んだ後に確かめる
        if (f.size > 8000000) {
          info.appendChild(el('p', { className: 'error', text: 'ファイルが大きすぎます（8MB まで）。' }));
          return;
        }
        var reader = new win.FileReader();
        reader.onload = function () {
          var data = null;
          try {
            data = JSON.parse(String(reader.result));
          } catch (e) {
            data = null;
          }
          if (!data || data.format !== 'n02-tournament-archive' || !data.tables || !data.event) {
            info.appendChild(el('p', { className: 'error', text: 'n02 の大会データのファイル（「大会のデータを保存」で作ったもの）ではありません。' }));
            return;
          }
          var sendSize = JSON.stringify({ format: data.format, formatVersion: data.formatVersion, event: data.event, tables: data.tables }).length;
          if (sendSize > 1900000) {
            info.appendChild(el('p', { className: 'error', text: 'この大会のデータは復元できる大きさ（約 190 万文字）を超えています（' + sendSize + ' 文字）。' }));
            return;
          }
          archive = data;
          var t = data.tables;
          var count = function (k) {
            return (t[k] || []).length;
          };
          info.appendChild(el('p', { text: '大会「' + data.event.name + '」（' + (data.exportedAt ? formatDateTime(data.exportedAt) + ' に保存' : '保存日時不明') + '）' }));
          info.appendChild(el('p', { className: 'muted small', text: '段階 ' + count('Stages') + '・選手 ' + count('Players') + '・試合 ' + count('Matches') + '（うち確定 ' + (t.Matches || []).filter(function (m) { return m.status === 'final'; }).length + '）。新しい大会として登録し、元の大会や他の大会は変更しません。' }));
          nameInput.value = String(data.event.name || '') + '（復元）';
          button.setAttribute('data-locked', '0');
          button.disabled = state.busy;
        };
        reader.readAsText(f);
      });
      button.addEventListener('click', function () {
        if (!archive) return;
        // 復元に使うのは各シートの行だけ。閲覧ページと同じ形の結果（results）は送らない（大きな大会でも送れる大きさにする。v1.0）
        var sent = {};
        Object.keys(archive).forEach(function (k) {
          if (k !== 'results') sent[k] = archive[k];
        });
        mutate('restoreEvent', { archive: sent, mode: mode.value, includePlayers: players.checked, name: nameInput.value }, function (r) {
          return '復元しました（選手 ' + r.restored.players + '・試合 ' + r.restored.matches + '）。';
        });
      });
      return el('section', { className: 'panel', id: 'restore-panel' }, [
        el('h3', { text: '保存したファイルから復元' }),
        el('p', { className: 'muted small', text: '「出力・印刷」タブ（または大会の削除の前）に保存した JSON ファイルから、新しい大会を作ります。管理パスワード・共同主催者・変更履歴は復元しません。ファイルの内容に不正があるときは何も登録しません。' }),
        field('ファイル', file),
        info,
        field('復元する内容', mode),
        playersField,
        field('新しい大会の名前', nameInput),
        el('div', { className: 'btn-row' }, [button]),
      ]);
    }

    /* ---------- ホーム（大会の一覧）と作成の入口 ---------- */

    var HOME_VIEWS = { new: { hash: '#new', title: '大会を作成' }, season: { hash: '#new-season', title: '期制リーグを作成' }, restore: { hash: '#restore', title: 'ファイルから復元' }, sample: { hash: '#sample', title: '検証用サンプル' } };

    /** ホームで開いている画面: 一覧（list）・作成（new）・期制リーグの作成（season）・復元（restore）・検証用サンプル（sample） */
    function homeView() {
      var view = state.route.mode === 'admin' ? state.ui.adminView : state.route.view;
      return HOME_VIEWS[view] ? view : 'list';
    }

    /** 管理者は URL を変えずに切り替える（#admin のまま）。主催者は URL を変える（ブラウザの「戻る」で一覧へ戻れる） */
    function openHomeView(view) {
      if (state.route.mode === 'admin') {
        state.ui.adminView = view;
        render();
        return;
      }
      goTo(HOME_VIEWS[view] ? HOME_VIEWS[view].hash : '');
    }

    /** event-card の一覧（主催者のホーム・管理者の一覧で共通） */
    function eventCards(events, admin) {
      return events.map(function (ev) {
        return el('article', { className: 'event-card' }, [
          el('div', { className: 'event-card__main' }, [
            el('h3', { text: ev.name }),
            el('p', { className: 'muted', text: [ev.dateLabel, EVENT_STATUS_LABEL[ev.status] || ev.status, admin && ev.organizerName ? '主催: ' + ev.organizerName : '', admin && ev.ownerEmail ? ev.ownerEmail : '', '選手 ' + ev.playerCount + ' 名', '確定 ' + ev.finalCount + ' / ' + ev.matchCount + ' 試合'].filter(Boolean).join('・') }),
            el('p', null, [
              el('span', { className: 'badge ' + (ev.isPublic ? 'badge--on' : ''), text: ev.isPublic ? '公開中' : '非公開' }),
              ev.isFeatured ? el('span', { className: 'badge badge--on', text: '既定表示' }) : null,
              ev.isSample ? el('span', { className: 'badge', text: 'サンプル' }) : null,
              ev.role === 'editor' ? el('span', { className: 'badge', text: '共同主催' }) : null,
              ev.staffPasswordSet ? el('span', { className: 'badge', text: '管理パスワード設定済み' }) : null,
              admin && !ev.ownerEmail ? el('span', { className: 'badge', text: '主催者未設定' }) : null,
              admin && ev.ownerEmail && ev.ownerLinked === false ? el('span', { className: 'badge', text: ev.ownerClaims ? '主催者の承認待ち ' + ev.ownerClaims : '主催者の紐付け待ち' }) : null,
            ]),
          ]),
          el('button', { className: 'btn', type: 'button', text: '開く', 'aria-label': ev.name + ' を開く', onClick: function () { openEvent(ev.id); } }),
        ]);
      });
    }

    /** 一覧の絞り込み（名前・状態）と並び（更新が新しい順）。通信はしない */
    function filterEvents(events, query, status) {
      var q = String(query || '').normalize('NFKC').toLowerCase().trim();
      return events
        .map(function (ev, i) {
          return { ev: ev, i: i };
        })
        .filter(function (x) {
          if (status && status !== 'all' && x.ev.status !== status) return false;
          return !q || String(x.ev.name || '').normalize('NFKC').toLowerCase().indexOf(q) !== -1;
        })
        .sort(function (a, b) {
          var ua = String(a.ev.updatedAt || '');
          var ub = String(b.ev.updatedAt || '');
          return ua === ub ? a.i - b.i : ua < ub ? 1 : -1;
        })
        .map(function (x) {
          return x.ev;
        });
    }

    /** 大会の一覧: 上に作成ボタン・検索・状態の絞り込み。作成欄は一覧に載せない（大会が増えても作成までの距離が変わらない） */
    function eventListPanel(title, admin) {
      var boot = state.boot;
      var ui = state.ui.home || (state.ui.home = { query: '', status: 'all' });
      var panel = el('section', { className: 'panel', id: 'event-list' });
      var more = el('details', { className: 'menu', id: 'create-more' }, [
        el('summary', { className: 'btn', text: 'その他の作成' }),
        el('div', { className: 'menu__items' }, [
          el('button', { className: 'btn btn--ghost', type: 'button', text: '期制リーグを作成', onClick: function () { openHomeView('season'); } }),
          el('button', { className: 'btn btn--ghost', type: 'button', text: 'ファイルから復元', onClick: function () { openHomeView('restore'); } }),
          el('button', { className: 'btn btn--ghost', type: 'button', text: '検証用サンプル', onClick: function () { openHomeView('sample'); } }),
        ]),
      ]);
      panel.appendChild(
        el('div', { className: 'list-head' }, [
          el('h2', { text: title }),
          el('div', { className: 'btn-row' }, [el('button', { className: 'btn btn--primary', type: 'button', id: 'open-create', text: '大会を作成', onClick: function () { openHomeView('new'); } }), more]),
        ])
      );
      if (draftCount('new')) panel.appendChild(el('p', { className: 'save-state save-state--dirty', text: '作成途中の入力が残っています（「大会を作成」から続けられます）。' }));
      var link = boot.role.link;
      // v0.9: Google が持ち主を保証しないアドレスの大会・招待は、主催者（招待）・管理者（大会）の承認を待つ
      if (!admin && link && link.pending) panel.appendChild(el('p', { className: 'notice', text: 'このアカウントの確認待ちが ' + link.pending + ' 件あります（大会の主催者・共同主催者としての紐付け）。承認されるとここに表示されます。招待した人（大会の主催者）または管理者に、ログインしたことを伝えてください。' }));
      if (state.bootStale) panel.appendChild(el('p', { className: 'muted small', id: 'list-refreshing', role: 'status', text: '前回取得した一覧を表示しています。最新の状態を確認中…' }));
      if (!boot.events.length) {
        panel.appendChild(el('p', { className: 'muted', text: 'まだ大会がありません。「大会を作成」から作成してください。' }));
        return panel;
      }
      var search = el('input', { className: 'input', id: 'home-search', type: 'search', value: ui.query, placeholder: '大会名で探す', autocomplete: 'off' });
      var statusChips = el('div', { className: 'chips', role: 'group', 'aria-label': '状態で絞り込む' });
      var count = el('p', { className: 'muted small', id: 'home-count', role: 'status' });
      var listBox = el('div', { className: 'event-cards' });
      var draw = function () {
        var shown = filterEvents(boot.events, ui.query, ui.status);
        listBox.textContent = '';
        eventCards(shown, admin).forEach(function (n) {
          listBox.appendChild(n);
        });
        count.textContent = shown.length === boot.events.length ? boot.events.length + ' 件（更新が新しい順）' : boot.events.length + ' 件中 ' + shown.length + ' 件を表示';
        if (!shown.length) listBox.appendChild(el('p', { className: 'muted', text: '条件に合う大会がありません。' }));
        Array.prototype.forEach.call(statusChips.childNodes, function (c) {
          c.setAttribute('aria-pressed', String(c.getAttribute('data-status') === ui.status));
        });
      };
      [['all', 'すべて']].concat(Object.keys(EVENT_STATUS_LABEL).map(function (k) { return [k, EVENT_STATUS_LABEL[k]]; })).forEach(function (o) {
        statusChips.appendChild(el('button', { type: 'button', className: 'chip', 'data-status': o[0], text: o[1], onClick: function () { ui.status = o[0]; draw(); } }));
      });
      search.addEventListener('input', function () {
        ui.query = search.value;
        draw();
      });
      panel.appendChild(el('div', { className: 'list-tools' }, [el('label', { className: 'visually-hidden', for: 'home-search', text: '大会名で探す' }), search, statusChips]));
      panel.appendChild(count);
      panel.appendChild(listBox);
      draw();
      return panel;
    }

    /** 作成・期制リーグ・復元・検証用サンプルの各画面（一覧とは別の画面） */
    function renderHomeSub(view) {
      var admin = state.route.mode === 'admin';
      var body = view === 'new' ? createForms() : view === 'season' ? seasonCreatePanel() : view === 'restore' ? restorePanel() : samplePanel();
      return el('div', { className: 'stack' }, [
        el('div', { className: 'event-head' }, [
          el('button', { className: 'btn btn--ghost', type: 'button', id: 'back-to-list', text: admin ? '← 大会一覧' : '← あなたの大会', onClick: function () { openHomeView('list'); } }),
          el('h2', { className: 'event-head__title', text: HOME_VIEWS[view].title }),
        ]),
        body,
      ]);
    }

    /** Google でログインした主催者のホーム: 自分の大会の一覧と、作成の入口 */
    function renderHome() {
      var view = homeView();
      if (view !== 'list') return renderHomeSub(view);
      return el('div', { className: 'stack' }, [eventListPanel('あなたの大会', false)]);
    }

    function renderAdminHome() {
      var boot = state.boot;
      var view = homeView();
      if (view !== 'list') return renderHomeSub(view);
      var wrap = el('div', { className: 'stack' }, [eventListPanel('すべての大会（管理者）', true)]);
      var viewerUrl = el('input', { className: 'input', id: 'viewer-url', value: boot.viewerUrl, placeholder: 'https://<ユーザー名>.github.io/<リポジトリ名>/' });
      wrap.appendChild(
        el('section', { className: 'panel' }, [
          el('h2', { text: '閲覧者用 URL' }),
          el('p', { className: 'muted', text: '閲覧ページ（GitHub Pages）の URL。各大会の「進行状況」に、大会ごとの閲覧用リンクとして表示されます。' }),
          el('form', {
            className: 'row',
            onSubmit: function (e) {
              e.preventDefault();
              mutate('setViewerUrl', { url: viewerUrl.value }, '保存しました。');
            },
          }, [el('label', { className: 'visually-hidden', for: 'viewer-url', text: '閲覧者用 URL' }), viewerUrl, el('button', { className: 'btn', type: 'submit', 'data-mut': true, text: '保存' })]),
          el('p', { className: 'muted small', text: 'データ保存先: ' + boot.storage.spreadsheetName + '（ID: ' + boot.storage.spreadsheetId + '）' }),
        ])
      );
      wrap.appendChild(diagnosePanel());
      return wrap;
    }

    /** データの点検（管理者だけ・読み取りだけ）。行どうしの参照の切れ・勝ち上がりの不一致などを一覧にする。修復はしない */
    function diagnosePanel() {
      var dg = state.ui.diagnose || {};
      var panel = el('section', { className: 'panel', id: 'diagnose' }, [
        el('h2', { text: 'データの点検（読み取りだけ）' }),
        el('p', { className: 'muted', text: 'シートの行どうしの参照の切れ、勝ち上がりの不一致、読めない設定、途中で止まった次期の作成の跡などを一覧にします。シートは書き換えません。直すときは、対象の大会と原因を確かめてから個別に行ってください。' }),
        el('div', { className: 'btn-row' }, [
          el('button', {
            className: 'btn',
            type: 'button',
            disabled: !!dg.loading,
            text: dg.loading ? '点検しています…' : dg.result ? 'もう一度点検する' : '点検する',
            onClick: function () {
              state.ui.diagnose = { loading: true };
              render();
              api
                .query('diagnoseStorage', {})
                .then(function (res) {
                  state.ui.diagnose = { result: res };
                  render();
                })
                .catch(function (err) {
                  state.ui.diagnose = {};
                  render();
                  handleError(err);
                });
            },
          }),
        ]),
      ]);
      var r = dg.result;
      if (!r) return panel;
      panel.appendChild(el('p', { className: r.total ? 'error' : 'muted', role: 'status', text: formatDateTime(r.checkedAt) + ' の点検: ' + (r.total ? r.total + ' 件の問題があります（' + r.kinds.map(function (k) { return k.label + ' ' + k.count; }).join('・') + '）。' + (r.truncated ? '一覧は先頭の ' + r.issues.length + ' 件です。' : '') : '問題は見つかりませんでした。') }));
      if (r.issues.length) {
        panel.appendChild(
          el('div', { className: 'table-wrap' }, [
            el('table', { className: 'table diagnose-table' }, [
              el('thead', null, [el('tr', null, ['種類', 'シート', '行の ID', '大会', '内容'].map(function (h) { return el('th', { scope: 'col', text: h }); }))]),
              el('tbody', null, r.issues.map(function (x) {
                return el('tr', null, [el('td', { text: x.label }), el('td', { text: x.sheet }), el('td', { text: x.id }), el('td', { text: x.eventId }), el('td', { text: x.detail })]);
              })),
            ]),
          ])
        );
      }
      return panel;
    }

    function field(label, control) {
      return el('label', { className: 'field' }, [el('span', { className: 'field__label', text: label }), control]);
    }

    function renderEvent() {
      var wrap = el('div', { className: 'stack' });
      var d = state.detail;
      var drafts = d ? draftCount(d.event.id) : 0;
      wrap.appendChild(
        el('div', { className: 'event-head' }, [
          state.route.mode === 'admin' || (state.google && !staffLogin(state.eventId)) ? el('button', { className: 'btn btn--ghost', type: 'button', id: 'back-to-list', text: state.route.mode === 'admin' ? '← 大会一覧' : '← あなたの大会', onClick: goHome }) : null,
          el('h2', { className: 'event-head__title', text: d ? d.event.name : '読み込み中…' }),
          d ? el('span', { className: 'badge', text: EVENT_STATUS_LABEL[d.event.status] || d.event.status }) : null,
          d ? el('span', { className: 'badge ' + (d.event.isPublic ? 'badge--on' : ''), text: d.event.isPublic ? '公開中' : '非公開' }) : null,
          d ? el('span', { className: 'badge badge--draft', id: 'draft-count', hidden: !drafts, text: drafts ? '未保存 ' + drafts : '' }) : null,
          d
            ? el('span', { className: 'event-head__fetch muted small' }, [
                el('span', { id: 'detail-at', role: 'status', text: state.detailRefreshing ? '更新中…' : '取得 ' + formatDateTime(new Date(state.detailAt || Date.now()).toISOString()) }),
                el('button', { className: 'btn btn--ghost btn--small', type: 'button', id: 'detail-refresh', text: '最新に更新', onClick: function () { loadDetail(d.event.id); render(); } }),
              ])
            : null,
        ])
      );
      if (!d) return wrap;
      var visible = TABS.filter(function (t) {
        return !t.when || t.when(d);
      });
      if (!visible.some(function (t) { return t.id === state.tab; })) state.tab = 'progress';
      var current = visible.filter(function (t) { return t.id === state.tab; })[0];
      var tabButton = function (t) {
        return el('button', {
          type: 'button',
          id: 'tab-' + t.id,
          className: 'tab ' + (t.primary ? 'tab--primary' : 'tab--secondary'),
          'aria-current': state.tab === t.id ? 'page' : null,
          text: t.label,
          onClick: function () {
            state.tab = t.id;
            state.ui.moreOpen = false;
            render();
          },
        });
      };
      var orderOf = function (node, id) {
        // PC の左メニューでは、主なメニューとその他を元の順に並べる（CSP のため style 属性ではなく CSSOM で指定）
        node.style.order = String(TABS.map(function (t) { return t.id; }).indexOf(id));
        return node;
      };
      // スマートフォン: 進行状況・試合結果・選手・その他。「その他」から残りの全メニューへ（大会設定まで 2 操作）。PC: 左に全部を並べる
      var more = el('button', {
        type: 'button',
        id: 'tab-more',
        className: 'tab tab--more',
        'aria-expanded': String(!!state.ui.moreOpen),
        'aria-controls': 'tabs-more',
        'aria-current': current && !current.primary ? 'true' : null,
        text: 'その他',
        'aria-label': current && !current.primary ? 'その他（' + current.label + ' を表示中）' : 'その他',
        onClick: function () {
          state.ui.moreOpen = !state.ui.moreOpen;
          render();
        },
      });
      var moreBox = el('div', { className: 'tabs__more' + (state.ui.moreOpen ? ' is-open' : ''), id: 'tabs-more' }, visible.filter(function (t) { return !t.primary; }).map(function (t) { return orderOf(tabButton(t), t.id); }));
      more.style.order = '99';
      moreBox.style.order = '100'; // スマートフォンでは、開いた一覧をメニューの行の下に出す
      var tabs = el('nav', { className: 'tabs', 'aria-label': '大会メニュー' }, visible.filter(function (t) { return t.primary; }).map(function (t) { return orderOf(tabButton(t), t.id); }).concat([more, moreBox]));
      var body = {
        progress: renderProgress,
        matches: renderMatches,
        schedule: renderSchedule,
        players: renderPlayers,
        format: renderFormat,
        pairing: renderPairing,
        settings: renderSettings,
        output: renderOutput,
        history: renderHistory,
        season: d.season ? renderSeason : renderProgress,
      }[state.tab]();
      // 試合のカードの外の欄（選手の編集など）で、別のタブの保存の後の描き直しで戻せなかった入力
      var lostHere = lostInputBox('@', '別の画面で内容が変わったため');
      wrap.appendChild(el('div', { className: 'event-layout' }, [tabs, el('div', { className: 'event-body' }, [current && !current.primary ? el('p', { className: 'event-body__title', text: current.label }) : null, lostHere, body])]));
      wrap.setAttribute('data-tab', state.tab);
      return wrap;
    }

    /* ---------- 段階の選択（試合結果・組み合わせタブ共通） ---------- */

    function currentStage() {
      var d = state.detail;
      var st = d.stages.filter(function (s) {
        return s.id === state.stageId;
      })[0];
      return st || d.stages[0];
    }

    function stageChips() {
      var d = state.detail;
      if (d.stages.length < 2) return null;
      var cur = currentStage();
      var chips = el('div', { className: 'chips', role: 'group', 'aria-label': '段階' });
      d.stages.forEach(function (st) {
        chips.appendChild(
          el('button', {
            type: 'button',
            className: 'chip',
            'aria-pressed': String(cur.id === st.id),
            text: st.name,
            onClick: function () {
              state.stageId = st.id;
              state.matchFilter = 'all';
              render();
            },
          })
        );
      });
      return chips;
    }

    /** 段階の試合を、見出しごとのまとまりにする（グループ・回戦・勝者側/敗者側・節） */
    function stageSections(st) {
      if (st.pairs) {
        // v1.0: 入替戦（組ごとに 1 試合）
        return st.pairs.map(function (pair) {
          return { id: pair.id, name: pair.name + (pair.players.length ? '（' + pair.players.map(function (x) { return x.name + '・' + x.source; }).join(' vs ') + '）' : ''), matches: pair.match ? [pair.match] : [] };
        });
      }
      if (st.groups) {
        return st.groups.map(function (g) {
          return { id: g.id, name: g.name, matches: g.matches };
        });
      }
      if (st.sides) {
        var out = [];
        st.sides.forEach(function (side) {
          side.rounds.forEach(function (r) {
            out.push({ id: side.side + r.round, name: r.label || side.label, matches: r.matches });
          });
        });
        return out;
      }
      if (st.nights) {
        return st.nights
          .filter(function (n) {
            return n.rounds.length;
          })
          .map(function (n) {
            return {
              id: n.id,
              name: n.name + (n.date ? '（' + n.date + '）' : ''),
              matches: n.rounds.reduce(function (all, r) {
                return all.concat(r.matches);
              }, []),
            };
          });
      }
      return (st.rounds || []).map(function (r) {
        return { id: 'r' + r.round, name: r.label, matches: r.matches };
      });
    }

    function stageMatches(st) {
      return stageSections(st).reduce(function (all, sec) {
        return all.concat(sec.matches);
      }, []);
    }

    function stageStatusText(st) {
      if (st.type === 'single_elimination' || st.type === 'double_elimination') {
        if (st.champion) return '優勝: ' + st.champion.name;
        if (!st.progress.total) return st.entries.length ? '出場 ' + st.entries.length + ' 名・トーナメント表は未作成' : '出場者未定';
      } else if (st.type === 'swiss') {
        return (st.swiss ? st.swiss.generated : 0) + ' / ' + st.config.rounds + ' 回戦' + (st.advanced ? '・進出確定済み' : '');
      } else if (st.type === 'series') {
        return st.nightsComplete + ' / ' + st.planned + ' 節' + (st.advanced ? '・進出確定済み' : '');
      } else if (st.advanced) {
        return '進出確定済み';
      }
      return '';
    }

    function renderProgress() {
      var d = state.detail;
      var p = d.progress;
      var panel = el('section', { className: 'panel' }, [el('h3', { text: '進行状況' })]);
      // 作成した直後: 次にすること（選手の登録 → 組み合わせ）へ進むボタンを出す。判定は読み込んだ大会の内容だけで行う
      var next = null;
      if (!d.players.length) {
        next = el('div', { className: 'next-step', id: 'next-step' }, [
          el('p', { text: 'まだ選手がいません。まず選手を登録してください。' }),
          el('button', { className: 'btn btn--primary', type: 'button', text: '選手を登録', onClick: function () { state.tab = 'players'; render(); } }),
        ]);
      } else if (!p.total) {
        next = el('div', { className: 'next-step', id: 'next-step' }, [
          el('p', { text: '選手 ' + d.players.length + ' 名を登録済みです。次は組み合わせを作成します。' }),
          el('button', { className: 'btn btn--primary', type: 'button', text: '組み合わせへ', onClick: function () { state.tab = 'pairing'; render(); } }),
        ]);
      }
      if (next) panel.appendChild(next);
      var pct = p.total ? Math.round((p.final / p.total) * 100) : 0;
      // CSP（style-src 'self'）では style 属性の文字列が無効になるため、幅は CSSOM で設定する
      var bar = el('div', { className: 'meter__bar' });
      bar.style.width = pct + '%';
      panel.appendChild(el('div', { className: 'meter', role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': pct }, [bar]));
      panel.appendChild(el('p', { text: '確定 ' + p.final + ' / ' + p.total + ' 試合（進行中 ' + p.live + '・未開始 ' + p.scheduled + (p.pending ? '・対戦待ち ' + p.pending : '') + (p.check ? '・要確認 ' + p.check : '') + '）' }));
      // 全段階が終わったら「終了」を案内する（終了にすると、閲覧ページの自動更新が止まり、実行数が増えない）
      var ev = d.event;
      var completion = d.completion || { complete: false, reasons: [] };
      var autoFinish = ev.config && ev.config.autoFinish;
      if (completion.complete && ev.status !== 'finished') {
        panel.appendChild(
          el('div', { className: 'notice finish-hint' }, [
            el('p', { text: 'すべての段階が終わりました。大会を「終了」にすると、閲覧ページの自動更新が止まります（終了にしなくても、1 時間変化がなければ止まります）。' }),
            el('button', {
              className: 'btn btn--primary',
              type: 'button',
              'data-mut': true,
              text: '大会を「終了」にする',
              onClick: function () {
                // requireComplete: 保存待ちの訂正などで終わっていない試合ができていたら、サーバーが終了にしない（Codex 監査 B-20）
                mutate('updateEvent', { eventId: ev.id, rev: ev.rev, name: ev.name, dateLabel: ev.dateLabel, status: 'finished', isPublic: ev.isPublic, isFeatured: ev.isFeatured, notes: ev.notes || '', requireComplete: true }, '大会を「終了」にしました。');
              },
            }),
          ])
        );
      } else if (!completion.complete && completion.reasons.length && p.total > 0) {
        panel.appendChild(el('div', { className: 'stack stack--tight' }, [
          el('p', { className: 'muted small', text: '終わっていないもの（' + (autoFinish ? 'すべて終わると自動で「終了」にします' : '自動終了は「大会設定」で有効にできます') + '）:' }),
          el('ul', { className: 'plain-list' }, completion.reasons.map(function (r) {
            return el('li', { text: r });
          })),
        ]));
      }
      if (ev.status === 'finished' && ev.config && ev.config.autoFinishedAt) {
        panel.appendChild(el('p', { className: 'muted small', text: '全段階が終わったので自動で「終了」にしました（' + formatDateTime(ev.config.autoFinishedAt) + '）。結果を訂正して終わっていない段階ができると「開催中」に戻ります。' }));
      }
      var rows = [];
      d.stages.forEach(function (st) {
        rows.push(
          el('tr', null, [
            el('th', { scope: 'row', text: st.name + '（' + STAGE_TYPE_LABEL[st.type] + '）' }),
            el('td', { text: st.progress.final + ' / ' + st.progress.total }),
            el('td', { text: String(st.progress.live) }),
            el('td', { text: stageStatusText(st) }),
          ])
        );
        (st.groups || []).forEach(function (g) {
          if (st.groups.length < 2) return;
          rows.push(el('tr', { className: 'sub' }, [el('th', { scope: 'row', text: '　' + g.name + '（' + g.players.length + ' 名）' }), el('td', { text: g.progress.final + ' / ' + g.progress.total }), el('td', { text: String(g.progress.live) }), el('td', { text: '' })]));
        });
      });
      panel.appendChild(
        el('div', { className: 'table-wrap' }, [
          el('table', { className: 'table' }, [
            el('thead', null, [el('tr', null, ['段階', '確定', '進行中', '状況'].map(function (h) { return el('th', { scope: 'col', text: h }); }))]),
            el('tbody', null, rows),
          ]),
        ])
      );

      var pub = el('section', { className: 'panel' }, [el('h3', { text: '公開' })]);
      if (d.publication.published) {
        pub.appendChild(el('p', { text: '閲覧画面に公開中（公開データ更新: ' + formatDateTime(d.publication.publishedAt) + '）' + (d.publication.isDefault ? '・既定表示の大会' : '') }));
      } else {
        pub.appendChild(el('p', { text: '非公開です。「大会設定」で公開にすると閲覧画面に表示されます。' }));
      }
      pub.appendChild(el('p', { className: 'muted small', text: '閲覧画面は約 60 秒ごとに自動更新されます（閲覧側のキャッシュを含め、反映まで最大 1〜2 分程度）。' }));
      if (d.snapshotBudget) {
        var b = d.snapshotBudget;
        pub.appendChild(el('p', { className: b.error || b.percent >= 80 ? 'error small' : 'muted small', text: '公開データの大きさ: ' + b.size.toLocaleString('ja-JP') + ' / ' + b.limit.toLocaleString('ja-JP') + ' 文字（' + b.percent + '%）。' + (b.error ? b.error : b.percent >= 80 ? '上限に近づいています。上限を超える変更は保存されません（段階・グループを分けるか、非公開にしてください）。' : '上限を超える変更は保存前に止めます。') }));
        // v1.0: 試合の多い大会は、試合一覧を分けて公開する（閲覧ページが分けた部分を取得して元の形に戻す）
        if (b.partitioned) pub.appendChild(el('p', { className: 'muted small', text: '試合が多いため、試合一覧を ' + b.parts + ' 個に分けて公開しています（分ける前 ' + b.fullSize.toLocaleString('ja-JP') + ' 文字 → 本体 ' + b.size.toLocaleString('ja-JP') + ' 文字 + 試合一覧 ' + (b.totalSize - b.size).toLocaleString('ja-JP') + ' 文字）。' }));
      }
      var viewerUrl = state.boot && state.boot.viewerUrl;
      if (viewerUrl && d.publication.published) {
        var href = viewerUrl + '?event=' + encodeURIComponent(d.event.id);
        pub.appendChild(el('p', null, [el('a', { href: href, target: '_blank', rel: 'noopener', text: '閲覧画面を開く' })]));
        pub.appendChild(renderShareQr(href, d.event));
      }
      pub.appendChild(
        el('button', {
          className: 'btn',
          type: 'button',
          'data-mut': true,
          text: '公開データを再生成',
          onClick: function () {
            mutate('republish', { eventId: d.event.id }, '公開データを再生成しました。');
          },
        })
      );
      return el('div', { className: 'stack' }, [panel, pub]);
    }

    function renderMatches() {
      var d = state.detail;
      var st = currentStage();
      var wrap = el('div', { className: 'stack' });
      // 試合が見つからない保存待ち（組み合わせの作り直しなどで試合がなくなった）: ここで取り消せるようにする（ほかの書き込みを止めたままにしない）
      var known = {};
      d.stages.forEach(function (s0) {
        stageSections(s0).forEach(function (sec) {
          sec.matches.forEach(function (m) {
            known[m.id] = true;
          });
        });
      });
      var orphans = queueFor(d.event.id).filter(function (e) {
        return !known[e.matchId];
      });
      if (orphans.length) {
        wrap.appendChild(el('section', { className: 'panel' }, [el('h3', { text: '試合が見つからない保存待ち（' + orphans.length + ' 件）' })].concat(orphans.map(function (e) {
          return queueNote(Object.assign({}, e, { manual: true, message: e.message || 'この保存待ちの試合が見つかりません（組み合わせの作り直しなど）。' })).body;
        }))));
      }
      var obsolete = obsoleteStaffEntries(d.event.id);
      var staffNow = queueActor().indexOf('staff:') === 0;
      if (obsolete.length) {
        wrap.appendChild(
          el('section', { className: 'panel', role: 'alert' }, [
            el('h3', { text: (staffNow ? '管理パスワードが変わる前のログインで残した保存待ち（' : 'スタッフのログイン（管理パスワード）で残した保存待ち（') + obsolete.length + ' 件）' }),
            el('p', { className: 'small', text: (staffNow ? '管理パスワードが変更されたため、この端末に残ったこれらの試合結果はもう送れません' : 'この端末で、スタッフのログインで入力した試合結果が送られずに残っています。今の管理パスワードでスタッフがログインし直すと送れます') + '（入力した点数は表示しません）。片付けると、サーバーで保存されたかを確かめ、まだ届いていない結果は送らずに端末から外します。片付けるまで、この大会の進出・削除などの操作は止めています。' }),
            obsolete.some(function (e) { return !!e.partialSeenAt; }) ? el('p', { className: 'error small', text: 'このうち ' + obsolete.filter(function (e) { return !!e.partialSeenAt; }).length + ' 件は、途中まで書き込まれた可能性があります（もう送られません）。勝ち上がり・順位などを確かめてから、もう一度押してください。' }) : null,
            el('div', { className: 'btn-row' }, [el('button', { className: 'btn btn--small', type: 'button', text: 'サーバーで確かめて片付ける', onClick: function () { resolveObsoleteStaff(d.event.id); } })]),
          ])
        );
      }
      // 試合がなくなった（対戦カードの削除など）ために、戻せなかった入力を出す場所がないもの
      var lostOrphans = Object.keys(state.lostInput).filter(function (id) {
        return id !== '@' && !known[id] && lostFor(id).length;
      });
      if (lostOrphans.length) {
        wrap.appendChild(el('section', { className: 'panel' }, [el('h3', { text: '試合が見つからない入力（' + lostOrphans.length + ' 試合）' })].concat(lostOrphans.map(function (id) {
          return lostInputBox(id, 'この試合が別の画面で削除されたため');
        }))));
      }
      var filters = el('div', { className: 'panel panel--tight' });
      var sc = stageChips();
      if (sc) filters.appendChild(sc);
      var sections = stageSections(st);
      if (sections.length > 1) {
        var chips = el('div', { className: 'chips', role: 'group', 'aria-label': st.groups ? 'グループ' : 'ラウンド' });
        [{ id: 'all', name: 'すべて' }].concat(sections).forEach(function (g) {
          chips.appendChild(el('button', { type: 'button', className: 'chip', 'aria-pressed': String(state.matchFilter === g.id), text: g.name, onClick: function () { state.matchFilter = g.id; render(); } }));
        });
        filters.appendChild(chips);
      }
      var chips2 = el('div', { className: 'chips', role: 'group', 'aria-label': '状態' });
      [{ id: 'open', name: '未確定のみ' }, { id: 'all', name: 'すべての状態' }, { id: 'final', name: '確定済みのみ' }].forEach(function (f) {
        chips2.appendChild(el('button', { type: 'button', className: 'chip', 'aria-pressed': String(state.statusFilter === f.id), text: f.name, onClick: function () { state.statusFilter = f.id; render(); } }));
      });
      filters.appendChild(chips2);
      wrap.appendChild(filters);

      var any = false;
      sections.forEach(function (sec) {
        if (state.matchFilter !== 'all' && state.matchFilter !== sec.id) return;
        // 保存待ちの結果は重ねて表示する。保存できていない結果は「未確定のみ」でも出す（確かめてもらうため）
        var ms = withQueue(sec.matches, d.event.id).filter(function (m) {
          if (state.statusFilter === 'open') return (m.status !== 'final' && m.status !== 'void' && m.status !== 'bye') || state.editing[m.id] || !!m.queued || staleDraftOf(m) || lostFor(m.id).length > 0;
          if (state.statusFilter === 'final') return m.status === 'final' || m.status === 'bye';
          return true;
        });
        if (!ms.length) return;
        any = true;
        // v1.0: 試合の多いグループ（50 人の総当たりなど）は節を選んで表示する（全試合を一度に描かない）
        var picker = null;
        if (sec.matches.length > ROUND_PICK_THRESHOLD) {
          var rp = roundPicker(sec, ms);
          picker = rp.node;
          ms = rp.matches;
        }
        wrap.appendChild(el('section', { className: 'panel' }, [el('h3', { text: sec.name }), picker].concat(ms.map(function (m) { return renderMatchEditor(m); }))));
      });
      wrap.appendChild(batchBar(st));
      if (!any) {
        var empty = stageMatches(st).length
          ? '該当する試合はありません。'
          : st.type === 'single_elimination' || st.type === 'double_elimination'
            ? 'トーナメント表がありません。「組み合わせ」タブで作成してください。'
            : st.type === 'swiss'
              ? '組み合わせがありません。「組み合わせ」タブで「次の回戦を組む」を押してください。'
              : st.type === 'series'
                ? '組み合わせのある節がありません。「組み合わせ」タブで節を組んでください。'
                : '対戦カードがありません。「組み合わせ」タブで作成してください。';
        wrap.appendChild(el('p', { className: 'panel muted', text: empty }));
      }
      return wrap;
    }

    var ROUND_PICK_THRESHOLD = 60;

    /** 節（回戦）の選択。既定は表示中の試合（絞り込み後）のうち最初の節。選んだ節は描き直しても保つ */
    function roundPicker(sec, shown) {
      var picks = state.ui.roundPick || (state.ui.roundPick = {});
      var rounds = [];
      var labelOf = {};
      var countOf = {};
      sec.matches.forEach(function (m) {
        if (labelOf[m.round] === undefined) {
          rounds.push(m.round);
          labelOf[m.round] = m.label || 'R' + m.round;
          countOf[m.round] = { all: 0, final: 0, shown: 0 };
        }
        countOf[m.round].all++;
        if (m.status === 'final' || m.status === 'bye') countOf[m.round].final++;
      });
      shown.forEach(function (m) {
        countOf[m.round].shown++;
      });
      var current = picks[sec.id];
      if (current === undefined || !countOf[current] || !countOf[current].shown) {
        var first = shown[0];
        current = first ? first.round : rounds[0];
      }
      var id = 'round-pick-' + sec.id;
      var select = el('select', { className: 'input input--auto', id: id }, rounds.map(function (r) {
        var c = countOf[r];
        return el('option', { value: String(r), selected: r === current ? true : null, disabled: c.shown ? null : true, text: labelOf[r] + '（確定 ' + c.final + ' / ' + c.all + '）' });
      }));
      select.addEventListener('change', function () {
        picks[sec.id] = Number(select.value);
        render();
      });
      return {
        node: el('div', { className: 'row row--tight' }, [el('label', { className: 'field__label', for: id, text: '節を選ぶ（全 ' + rounds.length + ' 節・' + sec.matches.length + ' 試合。絞り込みに合う節だけ選べます）' }), select]),
        matches: shown.filter(function (m) {
          return m.round === current;
        }),
      };
    }

    /** 下書きのうち、そのまま「確定」できる結果（Leg 制は画面側でも成立条件を確認。セット制の Leg 合計はサーバーで確認） */
    // サーバーの一括確定の上限（06_actions.js の MAX_BATCH_RESULTS_ と同じ。tests/batch-limit.test.mjs で照合）
    var MAX_BATCH_RESULTS = 64;

    /** 保存に添える、入力したときの試合の形式（サーバーは今の形式と違えば拒む） */
    function sentSpec(m) {
      return { format: m.spec.format, bestOf: m.spec.bestOf, setBestOf: m.spec.setBestOf === undefined ? null : m.spec.setBestOf };
    }

    function batchCandidates(st) {
      var out = [];
      withQueue(stageMatches(st), state.detail.event.id).forEach(function (m) {
        var dr = state.drafts[m.id];
        if (!dr || dr.actor !== draftOwner() || heldUnsure(m.id) || dr.rev !== m.rev || (dr.spec && !sameSpec(dr.spec, m.spec)) || m.storedStatus === 'final' || m.queued || m.status === 'pending' || m.status === 'bye' || m.status === 'void' || state.editing[m.id]) return;
        var spec = m.spec || { format: 'legs', bestOf: m.bestOf };
        if (spec.format === 'fixed') {
          if (checkFixed('final', dr.p1.trim(), dr.p2.trim(), spec.bestOf)) return;
          out.push({ m: m, result: { matchId: m.id, rev: m.rev, p1Legs: dr.p1.trim(), p2Legs: dr.p2.trim(), spec: m.spec ? sentSpec(m) : undefined } });
        } else if (spec.format === 'sets') {
          if (checkResult('final', dr.p1.trim(), dr.p2.trim(), spec.bestOf) || checkSetLegs('final', dr.p1.trim(), dr.p2.trim(), (dr.l1 || '').trim(), (dr.l2 || '').trim(), spec.setBestOf)) return;
          out.push({ m: m, result: { matchId: m.id, rev: m.rev, p1Sets: dr.p1.trim(), p2Sets: dr.p2.trim(), p1Legs: dr.l1.trim(), p2Legs: dr.l2.trim(), spec: m.spec ? sentSpec(m) : undefined } });
        } else {
          if (checkResult('final', dr.p1.trim(), dr.p2.trim(), spec.bestOf)) return;
          out.push({ m: m, result: { matchId: m.id, rev: m.rev, p1Legs: dr.p1.trim(), p2Legs: dr.p2.trim(), spec: m.spec ? sentSpec(m) : undefined } });
        }
      });
      return out;
    }

    /**
     * 入力済みの試合をまとめて確定するバー（画面下に固定）。入力のたびに件数を更新する。
     * 監査 PR-15: 1 回に送るのはサーバーの上限（MAX_BATCH_RESULTS）まで。多いときは画面の順で先頭から送り、
     * 残りの件数を示す（押すたびに次の分を送る）。保存できた分だけ下書きから外す
     */
    function batchBar(st) {
      var d = state.detail;
      var label = el('span', { className: 'batch-bar__label' });
      var button = el('button', { className: 'btn btn--primary', type: 'button', 'data-mut': true });
      var bar = el('div', { className: 'batch-bar', role: 'region', 'aria-label': 'まとめて確定' }, [label, button]);
      var current = [];
      var update = function () {
        var all = batchCandidates(st);
        current = all.slice(0, MAX_BATCH_RESULTS);
        var rest = all.length - current.length;
        bar.hidden = all.length < 2;
        label.textContent = '確定できる入力が ' + all.length + ' 試合あります' + (rest ? '（1 回に ' + MAX_BATCH_RESULTS + ' 試合まで。残り ' + rest + ' 試合はこの後に確定できます）' : '');
        button.textContent = current.length + ' 試合をまとめて確定' + (rest ? '（残り ' + rest + ' 試合）' : '');
        button.disabled = state.busy;
      };
      button.addEventListener('click', function () {
        var list = current.slice();
        if (list.length < 2) return;
        // 押した時点の下書き。送るまで・応答までに書き換えた下書きは、保存後も消さない（別の画面で変わった下書きとして確かめてもらう）
        list.forEach(function (c) {
          c.draft = state.drafts[c.m.id];
        });
        // 保存待ちの方式でも、まとめて確定は従来どおり 1 回の要求で送って応答を待つ（1 件でも成り立たなければ何も保存しない。
        // 先に押した 1 試合ずつの保存待ちがあれば、それを保存し終えてから送る（runMutation））
        invalidateAdvPreview();
        mutate('saveMatchResults', { eventId: d.event.id, results: list.map(function (c) { return c.result; }) }, function (r) {
          return r.saved + ' 試合の結果を確定しました。';
        }).then(function (data) {
          if (!data) return;
          list.forEach(function (c) {
            var dr = state.drafts[c.m.id];
            if (dr && c.draft && dr.p1 === c.draft.p1 && dr.p2 === c.draft.p2 && dr.l1 === c.draft.l1 && dr.l2 === c.draft.l2) delete state.drafts[c.m.id];
          });
          render();
        });
      });
      update();
      batchUi = update;
      return bar;
    }

    function numberInput(value, max, label, allowBlank, id) {
      return el('input', {
        id: id,
        className: 'legs-input',
        type: 'number',
        inputmode: 'numeric',
        min: 0,
        max: max,
        value: value === null || value === undefined ? (allowBlank ? '' : '0') : String(value),
        'aria-label': label,
      });
    }

    function specText(spec) {
      if (spec.format === 'fixed') return '固定 ' + spec.bestOf + ' Legs（引き分けあり）';
      return 'Best of ' + spec.bestOf + (spec.format === 'sets' ? ' セット（各セット Best of ' + spec.setBestOf + ' Legs）' : ' Legs');
    }

    /** 予定の 1 行（日付・時刻・会場・ボード・審判・延期） */
    function scheduleText(sch) {
      if (!sch) return '';
      var parts = [];
      if (sch.date) parts.push(sch.date.replace(/-/g, '/') + (sch.time ? ' ' + sch.time : '（時刻未定）'));
      else if (sch.status !== 'postponed') parts.push('日付未定');
      if (sch.venue) parts.push(sch.venue);
      if (sch.board) parts.push('ボード ' + sch.board);
      if (sch.referee) parts.push('審判 ' + sch.referee);
      if (sch.status) parts.push(SCHEDULE_STATUS_LABEL[sch.status] + (sch.original && (sch.original.date || sch.original.time) ? '（当初 ' + (sch.original.date || '未定').replace(/-/g, '/') + (sch.original.time ? ' ' + sch.original.time : '') + '）' : ''));
      return parts.join('・');
    }

    /** 試合の予定の編集（F07）と延期・振替（F08）。開いた欄は描き直しても開いたまま */
    function scheduleEditor(m) {
      var sch = m.schedule || {};
      var open = state.scheduleOpen[m.id];
      var idp = 'sch-' + m.id + '-';
      var summary = el('p', { className: 'match-editor__schedule muted small' }, [
        el('span', { text: scheduleText(m.schedule) || '予定は未設定' }),
        ' ',
        el('button', { className: 'btn btn--ghost btn--small', type: 'button', text: open ? '閉じる' : '予定・延期', 'aria-expanded': String(!!open), onClick: function () { state.scheduleOpen[m.id] = !open; render(); } }),
      ]);
      if (!open) return summary;
      var date = el('input', { className: 'input input--auto', id: idp + 'date', type: 'date', value: sch.date || '' });
      var time = el('input', { className: 'input input--auto', id: idp + 'time', type: 'time', value: sch.time || '' });
      var venue = el('input', { className: 'input', id: idp + 'venue', maxlength: 40, value: sch.venue || '' });
      var board = el('input', { className: 'input input--short', id: idp + 'board', maxlength: 20, value: sch.board || '' });
      var referee = el('input', { className: 'input', id: idp + 'referee', maxlength: 40, value: sch.referee || '' });
      var pDate = el('input', { className: 'input input--auto', id: idp + 'pdate', type: 'date' });
      var pTime = el('input', { className: 'input input--auto', id: idp + 'ptime', type: 'time' });
      var reason = el('input', { className: 'input', id: idp + 'reason', maxlength: 200, placeholder: '例: 会場の都合' });
      var box = el('div', { className: 'schedule-editor' }, [
        summary,
        inputReviewNote(m),
        el('div', { className: 'row row--tight' }, [
          el('label', { className: 'field' }, [el('span', { className: 'field__label', text: '日付' }), date]),
          el('label', { className: 'field' }, [el('span', { className: 'field__label', text: '時刻（空欄 = 未定）' }), time]),
          el('label', { className: 'field' }, [el('span', { className: 'field__label', text: 'ボード' }), board]),
        ]),
        el('div', { className: 'row row--tight' }, [
          el('label', { className: 'field' }, [el('span', { className: 'field__label', text: '会場' }), venue]),
          el('label', { className: 'field' }, [el('span', { className: 'field__label', text: '審判（表示名）' }), referee]),
        ]),
        el('div', { className: 'btn-row' }, [
          el('button', { className: 'btn', type: 'button', 'data-mut': true, 'data-locked': state.inputReview[m.id] ? '1' : '0', disabled: !!state.inputReview[m.id], text: '予定を保存', onClick: function () { mutate('setSchedule', { matchId: m.id, rev: m.rev, date: date.value, time: time.value, venue: venue.value, board: board.value, referee: referee.value }, '予定を保存しました。'); } }),
        ]),
      ]);
      if (m.storedStatus !== 'final') {
        box.appendChild(el('div', { className: 'stack stack--tight postpone' }, [
          el('span', { className: 'field__label', text: '延期・振替（当初の予定・理由・操作者を記録します。勝敗には数えません）' }),
          el('div', { className: 'row row--tight' }, [
            el('label', { className: 'field' }, [el('span', { className: 'field__label', text: '振替日（空欄 = 日程未定）' }), pDate]),
            el('label', { className: 'field' }, [el('span', { className: 'field__label', text: '時刻' }), pTime]),
          ]),
          el('label', { className: 'field' }, [el('span', { className: 'field__label', text: '理由（運営画面だけに表示）' }), reason]),
          el('div', { className: 'btn-row' }, [
            el('button', { className: 'btn', type: 'button', 'data-mut': true, 'data-locked': state.inputReview[m.id] ? '1' : '0', disabled: !!state.inputReview[m.id], text: '延期・振替を記録', onClick: function () { mutate('postponeMatch', { matchId: m.id, rev: m.rev, date: pDate.value, time: pTime.value, reason: reason.value }, '延期・振替を記録しました。'); } }),
          ]),
        ]));
      }
      if (sch.reason) box.appendChild(el('p', { className: 'muted small', text: '延期の理由: ' + sch.reason + (sch.changedBy ? '（' + sch.changedBy + '・' + formatDateTime(sch.changedAt) + '）' : '') }));
      return box;
    }

    /** 不戦勝・途中棄権・失格（F15）。記録上の勝者と、実際の Leg 数（途中棄権・失格のときだけ・任意）を分けて記録する */
    function specialResultEditor(m, sets) {
      var open = state.specialOpen[m.id];
      var toggle = el('button', { className: 'btn btn--ghost btn--small', type: 'button', text: open ? '特殊な結果を閉じる' : '不戦勝・棄権・失格', 'aria-expanded': String(!!open), onClick: function () { state.specialOpen[m.id] = !open; if (open) delete state.specialDraft[m.id]; render(); } });
      if (!open) return el('div', { className: 'btn-row' }, [toggle]);
      var idp = 'sp-' + m.id + '-';
      var type = el('select', { className: 'input input--auto', id: idp + 'type' }, [
        el('option', { value: 'walkover', text: '不戦勝（相手の当日棄権・不在。Leg 数は記録しません）' }),
        el('option', { value: 'retired', text: '途中棄権（その時点の Leg 数を残せます）' }),
        el('option', { value: 'disqualified', text: '失格' }),
      ]);
      var winner = el('select', { className: 'input input--auto', id: idp + 'winner' }, [
        el('option', { value: '1', text: '勝者（記録上）: ' + m.p1.name }),
        el('option', { value: '2', text: '勝者（記録上）: ' + m.p2.name }),
      ]);
      var l1 = numberInput('', 99, m.p1.name + ' のその時点の Leg（任意）', true, idp + 'l1');
      var l2 = numberInput('', 99, m.p2.name + ' のその時点の Leg（任意）', true, idp + 'l2');
      l1.className = l2.className = 'legs-input legs-input--small';
      var legsRow = el('div', { className: 'match-editor__legs' }, [el('span', { className: 'muted small', text: 'その時点の Leg（任意）' }), l1, el('span', { className: 'muted small', text: '-' }), l2]);
      var note = el('input', { className: 'input', id: idp + 'note', maxlength: 200, placeholder: '理由（必須。運営画面だけに表示）' });
      // 保存できなかった特殊な結果を「入力し直す」で戻した値（保存するか閉じるまで残す）。その後に試合が変わっていれば知らせる
      var back = state.specialDraft[m.id];
      // 戻した入力は、入力した人のログインのときだけ出す（ログインが変わったら捨てる）
      if (back && back.actor !== queueActor()) {
        delete state.specialDraft[m.id];
        back = null;
      }
      var backNote = null;
      if (back && back.sides && (back.sides[0] !== (m.p1 ? m.p1.id : '') || back.sides[1] !== (m.p2 ? m.p2.id : ''))) {
        // 入力した後に対戦者が変わった: 勝者は枠で入れるので欄に戻さない（Codex 監査 B-16）
        backNote = el('p', { className: 'error small', role: 'alert', text: '保存できなかった入力（' + (RESULT_TYPE_LABEL[back.type] || back.type) + '・理由「' + (back.note || '') + '」）は、その後にこの試合の対戦者が変わったため欄に戻していません。今の対戦者で入力し直してください。' });
        back = null;
      }
      if (back) {
        type.value = back.type;
        winner.value = back.winner;
        note.value = back.note;
        if (back.spec && !sameSpec(back.spec, m.spec)) {
          // 形式が変わった: その時点の Leg 数（形式で意味が変わる）は戻さない。値は閉じるまで残る案内に出す（Codex 監査 B-23）
          if (back.l1 || back.l2) {
            (state.lostInput[m.id] = state.lostInput[m.id] || []).push({ actor: draftOwner(), eventId: state.detail ? state.detail.event.id : '', name: 'その時点の Leg', value: (back.l1 || '—') + ' - ' + (back.l2 || '—') });
            back.l1 = back.l2 = '';
          }
          backNote = el('p', { className: 'error small', role: 'alert', text: '保存できなかった入力を戻しました。その後にこの試合の形式（Best of など）が変わったため、その時点の Leg 数は戻していません。今の形式で確かめてから確定してください。' });
        } else {
          l1.value = back.l1;
          l2.value = back.l2;
        }
        if (!backNote && back.rev !== m.rev) backNote = el('p', { className: 'error small', role: 'alert', text: '保存できなかった入力を戻しました。その後にこの試合の結果が変わっています。今の結果と対戦者を確かめてから確定してください。' });
      }
      var syncType = function () {
        legsRow.hidden = type.value === 'walkover';
      };
      type.addEventListener('change', syncType);
      syncType();
      return el('div', { className: 'special-result' }, [
        el('div', { className: 'btn-row' }, [toggle]),
        backNote,
        inputReviewNote(m),
        el('div', { className: 'row row--tight' }, [type, winner]),
        legsRow,
        note,
        el('p', { className: 'muted small', text: '確定した試合（他の試合）は消しません。選手が大会全体を棄権・失格する場合は「選手」タブから記録すると、残りの試合をまとめて処理できます。' + (sets ? ' セット制の途中棄権では Leg の合計だけを残します。' : '') }),
        el('div', { className: 'btn-row' }, [
          el('button', {
            className: 'btn btn--primary',
            type: 'button',
            'data-mut': true,
            'data-locked': state.inputReview[m.id] ? '1' : '0',
            disabled: !!state.inputReview[m.id],
            text: '特殊な結果で確定',
            onClick: function () {
              if (!note.value.trim()) {
                // 理由は必須（サーバーと同じ規則）。保存待ちに入れる前に止める
                note.focus();
                toast('error', '不戦勝・途中棄権・失格の理由を入力してください。');
                return;
              }
              // その時点の Leg 数（途中棄権・失格）: サーバーと同じ規則で先に確かめる（拒まれる結果を勝者として出さない。Codex 監査 B-23）
              var a = l1.value.trim();
              var b = l2.value.trim();
              if (type.value !== 'walkover' && (a !== '' || b !== '')) {
                var sp = m.spec || { format: 'legs', bestOf: m.bestOf };
                var bad = a === '' || b === '' ? '取得 Leg 数は両方入力するか、両方空欄にしてください' : sets ? checkSetLegs('live', '0', '0', a, b, sp.setBestOf) : sp.format === 'fixed' ? checkFixed('live', a, b, sp.bestOf) : checkResult('live', a, b, sp.bestOf);
                if (bad) {
                  l1.focus();
                  toast('error', '棄権・失格の時点の Leg 数は、まだ勝敗が決まっていない数にしてください（' + bad + '）。');
                  return;
                }
              }
              var sent = { type: type.value, winner: winner.value, note: note.value, l1: l1.value, l2: l2.value };
              // 応答を待つ間の描き直し（確定した試合）でもこの欄を残す: 待つ間に書き換えた値を描き直しで消さない（Codex 監査 B-13）
              var wasEditing = !!state.editing[m.id];
              state.editing[m.id] = true;
              saveResult(m, { matchId: m.id, rev: m.rev, status: 'final', correction: m.storedStatus === 'final', resultType: type.value, winnerSide: Number(winner.value), note: note.value, p1Legs: l1.value.trim(), p2Legs: l2.value.trim() }, '記録しました。', function () {
                delete state.drafts[m.id];
                // 書き換えた値は欄を開いたまま残す（描き直しが別の画面で変わった欄として「確かめた」まで保存させない）
                var changed = Object.keys(sent).some(function (k) {
                  var x = doc.getElementById(idp + k);
                  return !!x && x.value !== sent[k];
                });
                if (changed) return;
                delete state.specialOpen[m.id];
                delete state.specialDraft[m.id];
                delete state.editing[m.id];
                delete state.inputReview[m.id]; // 自分の保存で版が変わっただけ（確かめるものはない）
              }).then(function (ok) {
                if (!ok && !wasEditing) delete state.editing[m.id];
              });
            },
          }),
        ]),
      ]);
    }

    /** 別の画面で試合が変わって欄に戻せなかった入力（延期の理由・特殊な結果の理由など）: 値を見せて、入力し直すか閉じてもらう */
    function lostInputNote(m) {
      return lostInputBox(m.id, 'この試合が別の画面で変わったため');
    }

    /** 戻せなかった入力のうち、今の人・開いている大会の分（ほかのアカウントの入力は見せない） */
    function lostFor(matchId) {
      var me = draftOwner();
      var ev = state.detail ? state.detail.event.id : '';
      return (state.lostInput[matchId] || []).filter(function (x) {
        return x.actor === me && x.eventId === ev;
      });
    }

    function lostInputBox(matchId, why) {
      var lost = lostFor(matchId);
      if (!lost.length) return null;
      return el('div', { className: 'match-editor__queue-box', role: 'alert' }, [
        el('p', { className: 'error small', text: why + '、入力しかけた値を欄に戻せませんでした（保存していません）: ' + lost.map(function (x) { return x.name.trim() + '「' + x.value + '」'; }).join('、') + '。今の内容を確かめて、必要なら入力し直してください。' }),
        el('div', { className: 'btn-row' }, [
          el('button', {
            className: 'btn btn--small',
            type: 'button',
            text: '閉じる',
            onClick: function () {
              // 見せた分（今の人・開いている大会）だけを消す。ほかのアカウントの入力は残す（Codex 監査 B-8）
              var rest = (state.lostInput[matchId] || []).filter(function (x) {
                return lost.indexOf(x) === -1;
              });
              if (rest.length) state.lostInput[matchId] = rest;
              else delete state.lostInput[matchId];
              render();
            },
          }),
        ]),
      ]);
    }

    /** 別の画面で試合が変わった後も残した予定・特殊な結果の入力: 確かめるまで保存させない */
    function inputReviewNote(m) {
      if (!state.inputReview[m.id]) return null;
      return el('div', { className: 'match-editor__queue-box', role: 'alert' }, [
        el('p', { className: 'error small', text: 'この試合は別の画面で変わりました。入力しかけた予定・延期・特殊な結果の値は残しています。今の内容を確かめてから保存してください。' }),
        el('div', { className: 'btn-row' }, [el('button', { className: 'btn btn--small', type: 'button', text: '確かめた', onClick: function () { delete state.inputReview[m.id]; render(); } })]),
      ]);
    }

    /** 別の画面で試合が変わった後に残っている、今の人の下書き（確かめて戻すか捨ててもらうまでカードを残す） */
    function staleDraftOf(m) {
      var dr = state.drafts[m.id];
      return !!(dr && dr.actor === draftOwner() && (dr.rev !== m.rev || (dr.spec && !sameSpec(dr.spec, m.spec))) && m.status !== 'pending' && m.status !== 'bye' && m.status !== 'void');
    }

    function renderMatchEditor(m) {
      // 保存待ちがある試合は、保存できる（または取り消す）まで入力させない（1 試合 1 件）
      var queuedLock = !!m.queued || heldUnsure(m.id);
      var editing = !!state.editing[m.id] && !queuedLock;
      var locked = (m.storedStatus === 'final' && !editing) || queuedLock;
      var spec = m.spec || { format: 'legs', bestOf: m.bestOf };
      var sets = spec.format === 'sets';
      var fixed = spec.format === 'fixed';
      var meta = el('div', { className: 'match-editor__meta' }, [
        el('span', { text: (m.label || 'R' + m.round) + '・' + specText(spec) }),
        el('span', { className: 'status status--' + m.status, text: MATCH_STATUS_LABEL[m.status] || m.status }),
      ]);
      // 不戦・実施なし・相手未確定になった試合にも、保存できていない保存待ちの案内と取り消しを出す（前の試合の訂正などで変わった）
      var stray = el('div', null, [m.queued ? queueNote(m.queued).body : null, lostInputNote(m)]);
      if (m.status === 'bye') {
        return el('article', { className: 'match-editor match-editor--bye', 'data-match-id': m.id }, [meta, stray, el('p', { className: 'muted', text: m.p1.name + ' は不戦（Bye）です。勝ち点は段階の設定（不戦の点）で数えます。' })]);
      }
      if (m.status === 'void') {
        return el('article', { className: 'match-editor match-editor--pending', 'data-match-id': m.id }, [meta, stray, el('p', { className: 'muted', text: 'この試合は行いません（グランドファイナルで勝者側の選手が勝ったため）。' })]);
      }
      if (m.status === 'pending') {
        return el('article', { className: 'match-editor match-editor--pending', 'data-match-id': m.id }, [
          meta,
          stray,
          el('p', { className: 'muted', text: (m.p1.name || '（前の試合の勝者）') + ' vs ' + (m.p2.name || '（前の試合の勝者）') + '　対戦相手が決まると入力できます。' }),
          queuedLock ? el('div', { hidden: true }, [scheduleEditor(m.base || m)]) : scheduleEditor(m),
        ]);
      }
      var need = fixed ? spec.bestOf : legsToWin(spec.bestOf);
      var draft = state.drafts[m.id];
      // 下書きは、入力した人のログインのときだけ出す（ログインが変わったら捨てる）
      if (draft && draft.actor !== draftOwner()) {
        delete state.drafts[m.id];
        draft = null;
      }
      // 保存できなかった入力を「入力し直す」で戻した下書きは、その後に試合が変わっても捨てない（知らせて確かめてもらう）
      // 入力した後に試合の形式（Best of など）が変わった下書き: 別の単位の欄に戻さない（値を見せて捨ててもらう）
      // 入力した後に対戦者が変わった下書き（前の試合の訂正など）も入力欄に戻さない（点数は枠で入れるので別の選手に付く。Codex 監査 B-16）
      var sidesGone = !!(draft && draft.sides && (draft.sides[0] !== (m.p1 ? m.p1.id : '') || draft.sides[1] !== (m.p2 ? m.p2.id : '')));
      var specGone = !!(draft && ((draft.spec && !sameSpec(draft.spec, m.spec)) || sidesGone));
      var staleBack = !!(draft && !specGone && draft.fromQueue && draft.rev !== m.rev && !locked);
      // 保存待ち（別のタブの分を含む）で止めている間は、下書きを消さずに残す（表示には使わない）
      var reviewDraft = null;
      // 応答を待つ保存の結果が分からない試合: 送った入力（下書き）を見せたまま止める（同じ requestId で送り直すのはこの入力）
      var sentHold = unsureSave[m.id] !== undefined && !m.queued;
      if (sentHold) {
        // 送った内容を見せる（止めている間に書き換えた入力は state.drafts に残し、表示には使わない。Codex 監査 B-11）
        var sr = unsureSent[m.id];
        var sv = function (v) {
          return v === null || v === undefined ? '' : String(v);
        };
        draft = sr && !sr.resultType ? { p1: sv(sets ? sr.p1Sets : sr.p1Legs), p2: sv(sets ? sr.p2Sets : sr.p2Legs), l1: sets ? sv(sr.p1Legs) : '', l2: sets ? sv(sr.p2Legs) : '' } : null;
      } else if (queuedLock) draft = null;
      else if (!sentHold && draft && (specGone || (!staleBack && (draft.rev !== m.rev || locked)))) {
        // 別の画面で更新された試合の下書きは黙って捨てない（対戦者が変わったかもしれない）。入力欄には出さず、確かめて戻すか捨ててもらう
        if (specGone || draft.rev !== m.rev) reviewDraft = draft;
        else delete state.drafts[m.id]; // 確定済みの試合の訂正を閉じた
        draft = null;
      }
      var pick = function (key, stored) {
        return draft ? draft[key] : stored;
      };
      var idp = 'me-' + m.id + '-';
      var special = !!m.resultType;
      var p1 = numberInput(pick('p1', sets ? m.storedP1Sets : m.storedP1Legs), need, m.p1.name + (sets ? ' の取得セット' : ' の取得 Leg'), special, idp + 'p1');
      var p2 = numberInput(pick('p2', sets ? m.storedP2Sets : m.storedP2Legs), need, m.p2.name + (sets ? ' の取得セット' : ' の取得 Leg'), special, idp + 'p2');
      var l1 = sets ? numberInput(pick('l1', m.storedP1Legs), 99, m.p1.name + ' の取得 Leg（合計・任意）', true, idp + 'l1') : null;
      var l2 = sets ? numberInput(pick('l2', m.storedP2Legs), 99, m.p2.name + ' の取得 Leg（合計・任意）', true, idp + 'l2') : null;
      [p1, p2, l1, l2].forEach(function (x) {
        if (x) x.disabled = locked;
      });
      if (l1) l1.className = l2.className = 'legs-input legs-input--small';
      var draftMark = el('span', { className: 'match-editor__draft', text: '未保存の入力', hidden: !draft || sentHold });
      var onInput = function () {
        var prev = state.drafts[m.id];
        // 入力した人・戻した入力の印は、編集しても残す
        state.drafts[m.id] = { actor: draftOwner(), fromQueue: !!(prev && prev.fromQueue), rev: m.rev, spec: m.spec, sides: [m.p1 ? m.p1.id : '', m.p2 ? m.p2.id : ''], p1: p1.value, p2: p2.value, l1: l1 ? l1.value : '', l2: l2 ? l2.value : '' };
        draftMark.hidden = false;
        if (batchUi) batchUi();
      };
      [p1, p2, l1, l2].forEach(function (x) {
        if (x) x.addEventListener('input', onInput);
      });
      var msg = el('p', { className: 'match-editor__msg', role: 'status' });

      function send(status) {
        // セット制もセット数を先に確かめる（確定に足りないセット数を「確定（保存待ち）」・勝者として出さない。Codex 監査 B-20）
        var problem = fixed ? checkFixed(status, p1.value.trim(), p2.value.trim(), spec.bestOf) : checkResult(status, p1.value.trim(), p2.value.trim(), spec.bestOf, sets ? 'セット' : 'Leg');
        // セット制の Leg 合計がセット数と合わない結果も、保存待ちに入れない（勝者として出さない。Codex 監査 B-21）
        if (!problem && sets) problem = checkSetLegs(status, p1.value.trim(), p2.value.trim(), l1.value.trim(), l2.value.trim(), spec.setBestOf);
        if (problem) {
          msg.textContent = problem;
          return;
        }
        var payload = { matchId: m.id, rev: m.rev, status: status, correction: m.storedStatus === 'final' };
        if (sets) {
          payload.p1Sets = p1.value.trim();
          payload.p2Sets = p2.value.trim();
          payload.p1Legs = l1.value.trim();
          payload.p2Legs = l2.value.trim();
        } else {
          payload.p1Legs = p1.value.trim();
          payload.p2Legs = p2.value.trim();
        }
        // 送った後（応答を待つ間）に書き換えた入力は、保存できても消さない（別の画面で変わった下書きとして確かめてもらう。Codex 監査 B-12）
        var sent = { p1: p1.value, p2: p2.value, l1: l1 ? l1.value : '', l2: l2 ? l2.value : '' };
        saveResult(m, payload, status === 'final' ? '結果を確定しました。' : '保存しました。', function () {
          var dr = state.drafts[m.id];
          if (dr && (dr.p1 !== sent.p1 || dr.p2 !== sent.p2 || (dr.l1 || '') !== sent.l1 || (dr.l2 || '') !== sent.l2)) return;
          delete state.editing[m.id];
          delete state.drafts[m.id];
        });
      }

      var buttons;
      if (queuedLock) {
        buttons = [];
      } else if (locked) {
        buttons = [el('button', { className: 'btn', type: 'button', 'data-mut': true, text: '訂正', onClick: function () { state.editing[m.id] = true; render(); } })];
      } else {
        buttons = [
          el('button', { className: 'btn', type: 'button', 'data-mut': true, text: '進行中として保存', onClick: function () { send('live'); } }),
          el('button', { className: 'btn btn--primary', type: 'button', 'data-mut': true, text: editing ? '訂正して確定' : '確定', onClick: function () { send('final'); } }),
          el('button', {
            className: 'btn btn--ghost',
            type: 'button',
            'data-mut': true,
            text: '未開始に戻す',
            onClick: function () {
              p1.value = '0';
              p2.value = '0';
              if (l1) l1.value = l2.value = '';
              send('scheduled');
            },
          }),
        ];
        if (editing) buttons.push(el('button', { className: 'btn btn--ghost', type: 'button', text: 'キャンセル', onClick: function () { delete state.editing[m.id]; delete state.drafts[m.id]; render(); } }));
      }
      var winner = '';
      if (m.status === 'final') winner = m.draw ? '引き分け' : '勝者: ' + (m.winnerId === m.p1.id ? m.p1.name : m.p2.name);
      meta.insertBefore(draftMark, meta.lastChild);
      var q = m.queued ? queueNote(m.queued) : null;
      if (q) {
        // 保存待ちの結果は「確定済み」と書かない（サーバーで確定した結果と区別する）
        meta.lastChild.textContent = (m.status === 'final' ? '確定' : MATCH_STATUS_LABEL[m.status] || m.status) + '（' + q.label + '）';
        meta.lastChild.className = 'status status--queued' + (q.problem ? ' status--queue-problem' : '');
      }
      return el('article', { className: 'match-editor match-editor--' + m.status + (q ? ' match-editor--queued' : ''), 'data-match-id': m.id, 'data-rev': String(m.rev), 'data-sides': (m.p1 ? m.p1.id : '') + ',' + (m.p2 ? m.p2.id : ''), 'data-queue-state': m.queued ? m.queued.state : null }, [
        meta,
        q ? q.body : null,
        lostInputNote(m),
        el('div', { className: 'match-editor__row' }, [
          el('label', { className: 'match-editor__player' }, [el('span', { text: m.p1.name }), p1]),
          el('span', { className: 'match-editor__vs', text: 'vs' }),
          el('label', { className: 'match-editor__player match-editor__player--2' }, [p2, el('span', { text: m.p2.name })]),
        ]),
        sets
          ? el('div', { className: 'match-editor__legs' }, [el('span', { className: 'muted small', text: '取得 Leg（合計・任意）' }), l1, el('span', { className: 'muted small', text: '-' }), l2])
          : null,
        fixed ? el('p', { className: 'muted small', text: '合計 ' + spec.bestOf + ' Legs を投げて確定します（同数は引き分け）。' }) : null,
        winner ? el('p', { className: 'match-editor__winner', text: winner + (m.resultType ? '（' + RESULT_TYPE_LABEL[m.resultType] + (m.resultNote ? '・' + m.resultNote : '') + '）' : '') + (m.confirmedAt ? '（確定 ' + formatDateTime(m.confirmedAt) + '）' : '') }) : null,
        m.problems && m.problems.length ? el('p', { className: 'error small', text: '要確認: ' + m.problems.join(' / ') }) : null,
        msg,
        staleBack ? el('p', { className: 'error small', role: 'alert', text: '保存できなかった入力を戻しました。その後にこの試合の結果が変わっています。今の結果と対戦者を確かめてから保存してください。' }) : null,
        reviewDraft
          ? el('div', { className: 'match-editor__queue-box', role: 'alert' }, [
              // セット制の Leg 数（合計）も出す（形式が変わって欄に戻せないときに、ほかに見る場所がない。Codex 監査 B-22）
              el('p', { className: 'error small', text: 'この画面で入力しかけた結果（' + (reviewDraft.p1 || '—') + '-' + (reviewDraft.p2 || '—') + (reviewDraft.l1 || reviewDraft.l2 ? '・Leg ' + (reviewDraft.l1 || '—') + '-' + (reviewDraft.l2 || '—') : '') + '）は、その後にこの試合が別の画面で変わったため入力欄から外しました。' + (sidesGone ? 'この試合の対戦者が変わったため、入力欄には戻せません。今の対戦者で入力し直してください。' : specGone ? 'この試合の形式（Best of など）が変わったため、入力欄には戻せません。今の形式で入力し直してください。' : '今の対戦者と結果を確かめてから、入力欄に戻すか捨ててください。') }),
              el('div', { className: 'btn-row' }, [
                specGone ? null : el('button', { className: 'btn btn--small', type: 'button', text: '入力欄に戻す', onClick: function () { reviewDraft.rev = m.rev; if (m.storedStatus === 'final') state.editing[m.id] = true; render(); } }),
                el('button', { className: 'btn btn--small btn--ghost', type: 'button', text: '捨てる', onClick: function () { delete state.drafts[m.id]; render(); } }),
              ]),
            ])
          : null,
        el('div', { className: 'btn-row' }, buttons),
        // 保存待ちで止めている間は隠すだけ（入力しかけた値を残す。保存待ちが取り消されたら戻る）
        !locked ? specialResultEditor(m, sets) : queuedLock ? el('div', { hidden: true }, [specialResultEditor(m.base || m, sets)]) : null,
        queuedLock && !m.queued ? el('p', { className: 'error small', role: 'alert', text: '保存できたか分からないまま取り消した結果があります。「最新に更新」で最新の内容を読み込んでから入力してください。' }) : null,
        m.queued && !q.problem ? el('p', { className: 'muted small', text: '保存が終わると、この試合をもう一度入力できます（予定も保存の後に変えられます）。' }) : null,
        queuedLock ? el('div', { hidden: true }, [scheduleEditor(m.base || m)]) : scheduleEditor(m),
      ]);
    }

    /** 保存待ちの試合の印と、保存できなかったときの案内・操作 */
    function queueNote(e) {
      var problem = queueIsProblem(e);
      if (e.after) e = Object.assign({}, e, { manual: true, unsure: true, state: 'failed', message: '前の版の画面で、前の保存待ちの後に続けて入れた結果です（自動では送りません）。最新の内容を確かめてから、取り消して入力し直してください。' });
      var label = e.manual && e.state === 'unconfirmed' ? QUEUE_STATE_LABEL.unconfirmed : QUEUE_STATE_LABEL[e.state] || '保存待ち';
      if (!problem) return { label: label, problem: false, body: e.message ? el('p', { className: 'muted small', text: e.message }) : null };
      // 保存できたか分からないもの: 新しい要求で入力し直させない（同じ操作として送り直すか、取り消してサーバーの内容を見る）
      var actions = e.state === 'unconfirmed' || e.state === 'sending' || e.unsure ? [] : [el('button', { className: 'btn btn--small', type: 'button', text: '入力し直す', onClick: function () { queueDiscard(e, true); } })];
      if (e.state === 'unconfirmed' || e.state === 'retry') actions.unshift(el('button', { className: 'btn btn--small btn--primary', type: 'button', text: '同じ操作としてもう一度送る', onClick: function () { queueResend(e); } }));
      actions.push(el('button', { className: 'btn btn--small btn--ghost', type: 'button', text: 'この入力を取り消す', onClick: function () { queueDiscard(e, false); } }));
      return {
        label: label,
        problem: true,
        body: el('div', { className: 'match-editor__queue-box', role: 'alert' }, [
          el('p', { className: 'error small', text: (e.message || 'この結果は保存できていません。') + '（入力した内容: ' + queueSummary(e) + '）' }),
          el('div', { className: 'btn-row' }, actions),
        ]),
      };
    }

    function queueSummary(e) {
      var p = e.payload;
      var sets = p.p1Sets !== undefined;
      var score = sets ? p.p1Sets + '-' + p.p2Sets + ' セット' : (p.p1Legs === '' || p.p1Legs === null ? '—' : p.p1Legs) + '-' + (p.p2Legs === '' || p.p2Legs === null ? '—' : p.p2Legs);
      return (p.resultType ? RESULT_TYPE_LABEL[p.resultType] + '・' : '') + score + '・' + (MATCH_STATUS_LABEL[p.status] || p.status);
    }

    /* ---------- 次戦・未消化・予定（F06・F07・F13） ---------- */

    /** 試合の状態の区分: tbd（相手未確定）/ scheduled / live / postponed（延期・振替）/ final / void */
    function matchPhase(m) {
      if (m.status === 'pending') return 'tbd';
      if (m.status === 'void') return 'void';
      if (m.status === 'final' || m.status === 'bye') return 'final';
      if (m.schedule && m.schedule.status) return 'postponed';
      return m.status === 'live' ? 'live' : m.status === 'check' ? 'live' : 'scheduled';
    }

    var PHASE_LABEL = { tbd: '相手未確定', scheduled: '未開始', live: '進行中', postponed: '延期・振替', final: '確定', void: '実施なし' };

    function allEventMatches(d) {
      var list = [];
      d.stages.forEach(function (st, si) {
        stageSections(st).forEach(function (sec) {
          sec.matches.forEach(function (m) {
            list.push({ m: m, st: st, sec: sec, si: si });
          });
        });
      });
      return list;
    }

    function renderSchedule() {
      var d = state.detail;
      var ui = state.ui.sched || (state.ui.sched = { player: '', stage: 'all', section: 'all', date: '', board: '', phase: 'open' });
      var wrap = el('div', { className: 'stack' });
      var all = allEventMatches(d);
      var playerSel = el('select', { className: 'input input--auto', id: 'sched-player', 'aria-label': '選手で絞り込む' }, [el('option', { value: '', text: 'すべての選手' })].concat(
        d.players.map(function (p) {
          return el('option', { value: p.id, text: p.name, selected: ui.player === p.id ? true : null });
        })
      ));
      var stageSel = el('select', { className: 'input input--auto', id: 'sched-stage', 'aria-label': '段階で絞り込む' }, [el('option', { value: 'all', text: 'すべての段階' })].concat(
        d.stages.map(function (st) {
          return el('option', { value: st.id, text: st.name, selected: ui.stage === st.id ? true : null });
        })
      ));
      var curStage = d.stages.filter(function (st) {
        return st.id === ui.stage;
      })[0];
      var sectionSel = el('select', { className: 'input input--auto', id: 'sched-section', 'aria-label': '組・節・回戦で絞り込む', disabled: !curStage }, [el('option', { value: 'all', text: '組・節・回戦: すべて' })].concat(
        curStage
          ? stageSections(curStage).map(function (sec) {
              return el('option', { value: sec.id, text: sec.name, selected: ui.section === sec.id ? true : null });
            })
          : []
      ));
      var dateInput = el('input', { className: 'input input--auto', id: 'sched-date', type: 'date', value: ui.date, 'aria-label': '日付で絞り込む' });
      var boardInput = el('input', { className: 'input input--short', id: 'sched-board', value: ui.board, placeholder: 'ボード', 'aria-label': 'ボードで絞り込む' });
      var apply = function () {
        ui.player = playerSel.value;
        if (ui.stage !== stageSel.value) ui.section = 'all';
        ui.stage = stageSel.value;
        ui.section = ui.stage === 'all' ? 'all' : sectionSel.value;
        ui.date = dateInput.value;
        ui.board = boardInput.value.trim();
        render();
      };
      [playerSel, stageSel, sectionSel, dateInput].forEach(function (x) {
        x.addEventListener('change', apply);
      });
      boardInput.addEventListener('change', apply);
      var phases = [
        { id: 'open', name: '未消化（確定以外）' },
        { id: 'tbd', name: '相手未確定' },
        { id: 'scheduled', name: '未開始' },
        { id: 'live', name: '進行中' },
        { id: 'postponed', name: '延期・振替' },
        { id: 'final', name: '確定' },
        { id: 'all', name: 'すべて' },
      ];
      var chips = el('div', { className: 'chips', role: 'group', 'aria-label': '試合の状態' });
      phases.forEach(function (f) {
        chips.appendChild(el('button', { type: 'button', className: 'chip', 'aria-pressed': String(ui.phase === f.id), text: f.name, onClick: function () { ui.phase = f.id; render(); } }));
      });
      wrap.appendChild(el('section', { className: 'panel panel--tight' }, [el('div', { className: 'row row--tight' }, [playerSel, stageSel, sectionSel, dateInput, boardInput]), chips]));

      // 選んだ選手の次の試合（一意でないときは候補を全部出す）
      if (ui.player) {
        var mine = all.filter(function (x) {
          return x.m.p1.id === ui.player || x.m.p2.id === ui.player;
        });
        var ready = mine.filter(function (x) {
          var ph = matchPhase(x.m);
          return ph === 'scheduled' || ph === 'live' || ph === 'postponed';
        });
        var waiting = mine.filter(function (x) {
          return matchPhase(x.m) === 'tbd';
        });
        var pname = (d.players.filter(function (p) { return p.id === ui.player; })[0] || {}).name || '';
        var nextBox = el('section', { className: 'panel' }, [el('h3', { text: pname + ' の次の試合' })]);
        if (!ready.length && !waiting.length) nextBox.appendChild(el('p', { className: 'muted', text: '予定されている試合はありません（全試合が終わったか、次の段階の組み合わせがまだです）。' }));
        if (ready.length > 1) nextBox.appendChild(el('p', { className: 'muted small', text: '次の試合が 1 つに決まっていないため、候補をすべて表示します（' + ready.length + ' 試合）。' }));
        ready.concat(waiting).forEach(function (x) {
          var opp = x.m.p1.id === ui.player ? x.m.p2 : x.m.p1;
          nextBox.appendChild(el('p', null, [
            el('span', { className: 'status status--' + (matchPhase(x.m) === 'tbd' ? 'pending' : x.m.status), text: PHASE_LABEL[matchPhase(x.m)] }),
            ' ' + x.st.name + '・' + x.sec.name + '・' + (x.m.label || 'R' + x.m.round) + '　vs ' + (opp.id ? opp.name : '（相手は前の試合の結果で決まります）') + (x.m.schedule ? '　' + scheduleText(x.m.schedule) : ''),
          ]));
        });
        wrap.appendChild(nextBox);
      }

      var rows = all.filter(function (x) {
        var ph = matchPhase(x.m);
        if (ph === 'void') return ui.phase === 'all';
        if (ui.phase === 'open' && ph === 'final') return false;
        if (ui.phase !== 'open' && ui.phase !== 'all' && ph !== ui.phase) return false;
        if (ui.player && x.m.p1.id !== ui.player && x.m.p2.id !== ui.player) return false;
        if (ui.stage !== 'all' && x.st.id !== ui.stage) return false;
        if (ui.section !== 'all' && x.sec.id !== ui.section) return false;
        if (ui.date && !(x.m.schedule && x.m.schedule.date === ui.date)) return false;
        if (ui.board && !(x.m.schedule && x.m.schedule.board === ui.board)) return false;
        return true;
      });
      rows.sort(function (a, b) {
        var da = (a.m.schedule && a.m.schedule.date ? a.m.schedule.date + ' ' + (a.m.schedule.time || '99:99') : '9999');
        var db = (b.m.schedule && b.m.schedule.date ? b.m.schedule.date + ' ' + (b.m.schedule.time || '99:99') : '9999');
        return da < db ? -1 : da > db ? 1 : a.si - b.si || (a.m.round || 0) - (b.m.round || 0) || (a.m.order || 0) - (b.m.order || 0);
      });
      var table = el('table', { className: 'table schedule-table' }, [
        el('thead', null, [el('tr', null, ['予定', '段階・組', '試合', '対戦', 'ボード', '状態'].map(function (h) { return el('th', { scope: 'col', text: h }); }))]),
        el('tbody', null, rows.map(function (x) {
          var sch = x.m.schedule;
          return el('tr', null, [
            el('td', { text: sch && sch.date ? sch.date.replace(/-/g, '/') + (sch.time ? ' ' + sch.time : '（時刻未定）') : sch && sch.status === 'postponed' ? '日程未定' : '—' }),
            el('td', { text: x.st.name + '・' + x.sec.name }),
            el('td', { text: x.m.label || 'R' + x.m.round }),
            el('td', { text: (x.m.p1.id ? x.m.p1.name : '未定') + ' vs ' + (x.m.p2.id ? x.m.p2.name : x.m.status === 'bye' ? '（不戦）' : '未定') }),
            el('td', { text: sch && sch.board ? sch.board : '' }),
            el('td', { text: PHASE_LABEL[matchPhase(x.m)] + (sch && sch.status ? '（' + SCHEDULE_STATUS_LABEL[sch.status] + '）' : '') }),
          ]);
        })),
      ]);
      wrap.appendChild(el('section', { className: 'panel' }, [el('h3', { text: '試合の一覧（' + rows.length + ' 試合）' }), rows.length ? el('div', { className: 'table-wrap' }, [table]) : el('p', { className: 'muted', text: '該当する試合はありません。' }), el('p', { className: 'muted small', text: '日時・会場・ボード・審判・延期は「試合結果」タブの各試合の「予定・延期」から入力します。時刻は大会のタイムゾーン（' + (d.event.timezone || 'Asia/Tokyo') + '）で表示します。' })]));
      wrap.appendChild(weeklySchedulePanel(d));
      return wrap;
    }

    /** 毎週の日程（F13）: 節ごとの日付をプレビューしてから、未実施の試合にだけ適用する */
    function weeklySchedulePanel(d) {
      var targets = d.stages.filter(function (st) {
        return st.type === 'league' || st.type === 'round_robin' || st.type === 'series';
      });
      var panel = el('section', { className: 'panel' }, [el('h3', { text: '毎週の日程を作る' })]);
      if (!targets.length) {
        panel.appendChild(el('p', { className: 'muted', text: 'リーグ・ロビン・ポイントシリーズの段階で使えます。' }));
        return panel;
      }
      var ui = state.ui.weekly || (state.ui.weekly = { stageId: targets[0].id, start: '', weekdays: [], interval: 1, skips: '', time: '', venue: '', plan: null });
      var stage = el('select', { className: 'input input--auto', id: 'weekly-stage', 'aria-label': '段階' }, targets.map(function (st) {
        return el('option', { value: st.id, text: st.name, selected: st.id === ui.stageId ? true : null });
      }));
      var start = el('input', { className: 'input input--auto', id: 'weekly-start', type: 'date', value: ui.start });
      var boxes = WEEKDAY_LABEL.map(function (w, i) {
        return el('label', { className: 'check check--inline' }, [el('input', { type: 'checkbox', value: String(i), checked: ui.weekdays.indexOf(i) !== -1 }), w]);
      });
      var interval = el('select', { className: 'input input--short', id: 'weekly-interval' }, [1, 2, 3, 4].map(function (n) {
        return el('option', { value: String(n), text: n === 1 ? '毎週' : n + ' 週ごと', selected: ui.interval === n ? true : null });
      }));
      var skips = el('textarea', { className: 'input', id: 'weekly-skips', rows: 3, placeholder: '休催日（1 行に 1 日。例: 2026-11-23）', value: ui.skips });
      var time = el('input', { className: 'input input--auto', id: 'weekly-time', type: 'time', value: ui.time });
      var venue = el('input', { className: 'input', id: 'weekly-venue', maxlength: 40, value: ui.venue, placeholder: '会場（任意）' });
      var out = el('div', { className: 'stack stack--tight', 'aria-live': 'polite' });
      var payload = function () {
        ui.stageId = stage.value;
        ui.start = start.value;
        ui.weekdays = boxes
          .map(function (b) {
            return b.firstChild;
          })
          .filter(function (c) {
            return c.checked;
          })
          .map(function (c) {
            return Number(c.value);
          });
        ui.interval = Number(interval.value);
        ui.skips = skips.value;
        ui.time = time.value;
        ui.venue = venue.value;
        return {
          eventId: d.event.id,
          stageId: ui.stageId,
          startDate: ui.start,
          weekdays: ui.weekdays,
          intervalWeeks: ui.interval,
          skipDates: ui.skips.split(/[\r\n,、]+/).map(function (x) { return x.trim(); }).filter(Boolean),
          time: ui.time,
          venue: ui.venue,
        };
      };
      if (ui.plan) {
        out.appendChild(el('p', { className: 'muted small', text: '次の日付を割り当てます（祝日は自動で判定しません。休みにする日は休催日に入れてください）。' + (ui.plan.untouched ? '結果の入っている ' + ui.plan.untouched + ' 試合は変更しません。' : '') }));
        out.appendChild(el('ol', { className: 'plain-list' }, ui.plan.plan.map(function (x) {
          return el('li', { text: x.label + ': ' + x.date.replace(/-/g, '/') + ' (' + WEEKDAY_LABEL[new Date(x.date + 'T00:00:00Z').getUTCDay()] + ')' + (x.time ? ' ' + x.time : '') });
        })));
        if (ui.plan.skipped.length) out.appendChild(el('p', { className: 'muted small', text: '休催日として飛ばした日: ' + ui.plan.skipped.join('、') }));
        out.appendChild(el('div', { className: 'btn-row' }, [
          el('button', {
            className: 'btn btn--primary',
            type: 'button',
            'data-mut': true,
            text: 'この日程を適用',
            onClick: function () {
              mutate('applyWeeklySchedule', payload(), function (r) {
                return r.changed + ' 試合に日程を入れました' + (r.untouched ? '（結果の入っている ' + r.untouched + ' 試合は変更していません）' : '') + '。';
              }).then(function (data) {
                if (data) {
                  ui.plan = null;
                  render();
                }
              });
            },
          }),
          el('button', { className: 'btn btn--ghost', type: 'button', text: 'やめる', onClick: function () { ui.plan = null; render(); } }),
        ]));
      }
      panel.appendChild(el('div', { className: 'stack stack--tight' }, [
        el('div', { className: 'row row--tight' }, [field('段階', stage), field('開始日', start), field('間隔', interval), field('開始時刻（任意）', time)]),
        el('div', { className: 'field' }, [el('span', { className: 'field__label', text: '開催する曜日' }), el('div', { className: 'row row--tight' }, boxes)]),
        field('休催日（祝日などは手で入力）', skips),
        field('会場（任意）', venue),
        el('div', { className: 'btn-row' }, [
          el('button', {
            className: 'btn',
            type: 'button',
            text: '日程をプレビュー',
            onClick: function () {
              api
                .query('previewWeeklySchedule', payload())
                .then(function (res) {
                  ui.plan = res;
                  render();
                })
                .catch(handleError);
            },
          }),
        ]),
        out,
      ]));
      return panel;
    }

    /** 閲覧ページの QR コード（参加者に配る・掲示する用）。閲覧ページ側にも同じ QR が表示される */
    function renderShareQr(href, event) {
      var matrix = qrMatrix(href);
      if (!matrix) return el('p', { className: 'muted small', text: 'QR コードを表示できませんでした（qrcode.js が読み込まれていません）。' });
      var url = el('code', { className: 'qr-share__url', text: href });
      return el('div', { className: 'qr-share' }, [
        el('div', { className: 'qr-share__code' }, [qrSvg(matrix, event.name + ' の閲覧ページの QR コード')]),
        el('div', { className: 'stack stack--tight' }, [
          el('strong', { text: '閲覧ページの QR コード' }),
          el('p', { className: 'muted small', text: '参加者がスマホのカメラで読み取ると、この大会の閲覧ページが開きます。閲覧ページを大きな画面で開くと、右下にも同じ QR コードが表示されます。' }),
          url,
          el('div', { className: 'btn-row' }, [
            el('button', {
              className: 'btn',
              type: 'button',
              text: '画像（PNG）で保存',
              onClick: function () {
                qrPngBlob(matrix, function (blob) {
                  if (!blob) {
                    toast('error', '画像を作れませんでした。');
                    return;
                  }
                  var a = el('a', { href: URL.createObjectURL(blob), download: 'qr-' + event.id + '.png' });
                  doc.body.appendChild(a);
                  a.click();
                  a.remove();
                  setTimeout(function () {
                    URL.revokeObjectURL(a.href);
                  }, 10000);
                });
              },
            }),
            el('button', {
              className: 'btn',
              type: 'button',
              text: 'URL をコピー',
              onClick: function () {
                var nav = win.navigator;
                if (nav.clipboard && nav.clipboard.writeText) {
                  nav.clipboard.writeText(href).then(function () {
                    toast('ok', 'コピーしました。');
                  }, function () {
                    toast('error', 'コピーできませんでした。URL を長押しして選択してください。');
                  });
                } else {
                  toast('error', 'コピーできませんでした。URL を長押しして選択してください。');
                }
              },
            }),
          ]),
        ]),
      ]);
    }

    /** 削除など取り消しにくい操作は、2 回押しで実行する */
    function confirmButton(label, confirmLabel, onConfirm) {
      var armed = false;
      var timer = null;
      var b = el('button', { className: 'btn btn--danger', type: 'button', 'data-mut': true, text: label });
      b.addEventListener('click', function () {
        if (!armed) {
          armed = true;
          b.textContent = confirmLabel;
          timer = setTimeout(function () {
            armed = false;
            b.textContent = label;
          }, 4000);
          return;
        }
        clearTimeout(timer);
        onConfirm();
      });
      return b;
    }

    function renderPlayers() {
      var d = state.detail;
      var wrap = el('div', { className: 'stack' });
      var area = el('textarea', { className: 'input', id: 'bulk-names', rows: 5, placeholder: '1 行に 1 名ずつ入力' });
      wrap.appendChild(
        el('section', { className: 'panel' }, [
          el('h3', { text: '選手を追加' }),
          el('form', {
            className: 'form',
            onSubmit: function (e) {
              e.preventDefault();
              var names = area.value.split(/\r?\n/).map(function (s) { return s.trim(); }).filter(Boolean);
              if (!names.length) {
                toast('error', '選手名を入力してください。');
                return;
              }
              mutate('addPlayers', { eventId: d.event.id, names: names }, function (r) { return (r && r.added) + ' 名を追加しました。'; });
            },
          }, [el('label', { className: 'visually-hidden', for: 'bulk-names', text: '選手名' }), area, el('button', { className: 'btn btn--primary', type: 'submit', 'data-mut': true, text: '追加' })]),
        ])
      );
      wrap.appendChild(csvImportPanel(d));
      var groupName = {};
      d.groups.forEach(function (g) {
        groupName[g.id] = g.name;
      });
      var list = el('section', { className: 'panel' }, [
        el('h3', { text: '登録選手（' + d.players.length + ' 名）' }),
        el('p', { className: 'muted small', text: '所属・Rt・シードは任意です。所属が空欄の選手は「所属なし」として扱います（1 つの所属にはまとめません）。Rt は組分けの目安で、ソフトダーツの Rt はスティールダーツの実力を保証するものではありません。所属・Rt を閲覧ページに出すかは「大会設定」で選べます（既定は出さない）。メモは運営画面だけに表示します。' }),
      ]);
      d.players.forEach(function (p) {
        var idp = 'pl-' + p.id + '-';
        var input = el('input', { className: 'input', id: idp + 'name', value: p.name, maxlength: 40, 'aria-label': '選手名' });
        var aff = el('input', { className: 'input', id: idp + 'aff', value: p.affiliation || '', maxlength: 40, placeholder: '所属', 'aria-label': p.name + ' の所属' });
        var rt = el('input', { className: 'input input--short', id: idp + 'rt', value: p.rating || '', maxlength: 6, placeholder: 'Rt', inputmode: 'decimal', 'aria-label': p.name + ' の Rt' });
        var seed = el('input', { className: 'input input--short', id: idp + 'seed', value: p.seed ? String(p.seed) : '', maxlength: 3, placeholder: 'シード', inputmode: 'numeric', 'aria-label': p.name + ' のシード' });
        var notes = el('input', { className: 'input', id: idp + 'notes', value: p.notes || '', maxlength: 200, placeholder: 'メモ（非公開）', 'aria-label': p.name + ' のメモ（非公開）' });
        var w = p.withdrawn;
        list.appendChild(
          el('div', { className: 'player-row player-row--v8', 'data-player-id': p.id }, [
            el('div', { className: 'player-row__fields' }, [input, aff, rt, seed, notes]),
            el('span', { className: 'muted small', text: (groupName[p.groupId] || '未割当') + (p.matchCount ? '・' + p.matchCount + ' 試合' : '') + (w ? '・' + (w.kind === 'disqualified' ? '失格' : '棄権') + '（' + w.reason + '）' : '') }),
            el('div', { className: 'btn-row' }, [
              el('button', { className: 'btn', type: 'button', 'data-mut': true, text: '保存', onClick: function () { mutate('updatePlayer', { playerId: p.id, rev: p.rev, name: input.value, affiliation: aff.value, rating: rt.value, seed: seed.value, notes: notes.value }, '保存しました。'); } }),
              w
                ? el('button', { className: 'btn btn--ghost', type: 'button', 'data-mut': true, text: '棄権・失格の記録を外す', onClick: function () { mutate('reinstatePlayer', { playerId: p.id, rev: p.rev }, '記録を外しました（処理済みの試合の結果は変わりません）。'); } })
                : el('button', { className: 'btn btn--ghost', type: 'button', text: '棄権・失格', onClick: function () { state.ui.withdraw = { playerId: p.id, preview: null }; render(); loadWithdrawPreview(p.id); } }),
              confirmButton('削除', '本当に削除', function () { mutate('deletePlayer', { playerId: p.id, rev: p.rev }, '削除しました。'); }),
            ]),
            state.ui.withdraw && state.ui.withdraw.playerId === p.id ? withdrawPanel(p) : null,
          ])
        );
      });
      wrap.appendChild(list);
      return wrap;
    }

    function loadWithdrawPreview(playerId) {
      api
        .query('previewWithdraw', { eventId: state.detail.event.id, playerId: playerId })
        .then(function (res) {
          if (state.ui.withdraw && state.ui.withdraw.playerId === playerId) {
            state.ui.withdraw.preview = res;
            render();
          }
        })
        .catch(handleError);
    }

    /** 棄権・失格（F15）: 残りの試合の扱いを確認してから記録する */
    function withdrawPanel(p) {
      var pv = state.ui.withdraw.preview;
      var kind = el('select', { className: 'input input--auto', id: 'wd-kind' }, [el('option', { value: 'withdrawn', text: '棄権' }), el('option', { value: 'disqualified', text: '失格' })]);
      var reason = el('input', { className: 'input', id: 'wd-reason', maxlength: 200, placeholder: '理由（必須。運営画面だけに表示）' });
      var actionText = { walkover: '未開始 → 相手の不戦勝（Leg 数は記録しない）', retired: '進行中 → 途中棄権（その時点の Leg 数のまま相手の勝ち）', pending: '相手未確定 → 相手が決まった時点で不戦勝' };
      return el('div', { className: 'withdraw-panel notice' }, [
        el('h4', { text: p.name + ' の棄権・失格' }),
        !pv
          ? el('p', { className: 'muted small', text: '残りの試合を確認しています…' })
          : el('div', { className: 'stack stack--tight' }, [
              el('p', { className: 'small', text: '確定済みの ' + pv.finals + ' 試合はそのまま残します。残りの試合（' + pv.affected.length + ' 試合）は次のように処理します。以後のスイス式の組み合わせ・シリーズの節には入れません。' }),
              pv.affected.length
                ? el('ul', { className: 'plain-list' }, pv.affected.map(function (a) {
                    return el('li', { text: a.stage + '・' + a.label + (a.opponent ? '（相手: ' + a.opponent + '）' : '') + ': ' + actionText[a.action] });
                  }))
                : null,
            ]),
        el('div', { className: 'row row--tight' }, [kind, reason]),
        el('div', { className: 'btn-row' }, [
          el('button', {
            className: 'btn btn--danger',
            type: 'button',
            'data-mut': true,
            'data-locked': pv ? null : '1',
            text: 'この内容で記録する',
            onClick: function () {
              mutate('withdrawPlayer', { eventId: state.detail.event.id, playerId: p.id, rev: p.rev, kind: kind.value, reason: reason.value }, function (r) {
                return '記録しました（' + r.matches + ' 試合を処理）。';
              }).then(function (data) {
                if (data) {
                  state.ui.withdraw = null;
                  render();
                }
              });
            },
          }),
          el('button', { className: 'btn btn--ghost', type: 'button', text: 'やめる', onClick: function () { state.ui.withdraw = null; render(); } }),
        ]),
      ]);
    }

    /**
     * CSV からの選手登録（F11）: ファイルを読み、行ごとの確認（不正な行・同名の候補・上限）を表示してから登録する。
     * 不正な行があるときは登録しない（一部だけ黙って登録しない）。同名の選手は同一人物とみなさず、行を外すか名前を変えてもらう。
     */
    function csvImportPanel(d) {
      var ui = state.ui.csv || (state.ui.csv = { result: null, encoding: '', excluded: {} });
      var file = el('input', { type: 'file', id: 'csv-file', accept: '.csv,text/csv' });
      var panel = el('section', { className: 'panel' }, [
        el('h3', { text: 'CSV から登録' }),
        el('p', { className: 'muted small', text: '1 行目に見出し（名前・所属・Rt・シード）を付けた CSV を読み込めます。見出しがなければ 1 列目から順に名前・所属・Rt・シードとして読みます。Excel の「CSV UTF-8」と通常の CSV（Shift_JIS）のどちらでも読めます。「出力・印刷」タブの選手一覧の CSV をそのまま読み込めます。' }),
        field('CSV ファイル', file),
      ]);
      file.addEventListener('change', function () {
        var f = file.files && file.files[0];
        if (!f) return;
        if (f.size > 500000) {
          toast('error', 'ファイルが大きすぎます（500KB まで）。');
          return;
        }
        var reader = new win.FileReader();
        reader.onload = function () {
          var dec = global.TPAdminIO.decodeCsvBytes(new Uint8Array(reader.result));
          var table = global.TPAdminIO.parseCsv(dec.text);
          ui.result = global.TPAdminIO.importRows(table, d.players.map(function (p) { return p.name; }), 40);
          ui.encoding = dec.encoding;
          ui.excluded = {};
          render();
        };
        reader.readAsArrayBuffer(f);
      });
      var r = ui.result;
      if (!r) return panel;
      if (r.problem) {
        panel.appendChild(el('p', { className: 'error', text: r.problem }));
        return panel;
      }
      var rows = r.rows;
      var included = rows.filter(function (x) {
        return !ui.excluded[x.line];
      });
      var bad = included.filter(function (x) {
        return x.problems.length;
      });
      var warn = included.filter(function (x) {
        return x.warnings.length;
      });
      var room = 128 - d.players.length;
      panel.appendChild(el('p', { className: 'small', text: rows.length + ' 行を読みました（文字コード: ' + ui.encoding + '）。登録する ' + included.length + ' 行のうち、直す必要がある行 ' + bad.length + '・確認が必要な行 ' + warn.length + '。' + (r.unknownHeaders.length ? '使わない列: ' + r.unknownHeaders.join('、') + '。' : '') }));
      if (included.length > room) panel.appendChild(el('p', { className: 'error small', text: '1 大会の選手は 128 名までです（あと ' + room + ' 名）。' }));
      var table = el('table', { className: 'table' }, [
        el('thead', null, [el('tr', null, ['登録', '行', '名前', '所属', 'Rt', 'シード', '確認'].map(function (h) { return el('th', { scope: 'col', text: h }); }))]),
        el('tbody', null, rows.map(function (x) {
          var cb = el('input', { type: 'checkbox', checked: !ui.excluded[x.line], 'aria-label': x.line + ' 行目を登録する' });
          cb.addEventListener('change', function () {
            ui.excluded[x.line] = !cb.checked;
            render();
          });
          return el('tr', { className: x.problems.length ? 'row--error' : x.warnings.length ? 'row--warn' : '' }, [
            el('td', null, [cb]),
            el('td', { text: String(x.line) }),
            el('td', { text: x.name }),
            el('td', { text: x.affiliation }),
            el('td', { text: x.rating }),
            el('td', { text: x.seed }),
            el('td', { text: x.problems.concat(x.warnings).join(' / ') || 'OK' }),
          ]);
        })),
      ]);
      panel.appendChild(el('div', { className: 'table-wrap' }, [table]));
      panel.appendChild(el('p', { className: 'muted small', text: '同じ名前の選手が登録済みの行は、同一人物なら外し、別の人なら CSV の名前を区別して（例: 所属を付ける）読み込み直してください。' }));
      panel.appendChild(el('div', { className: 'btn-row' }, [
        el('button', {
          className: 'btn btn--primary',
          type: 'button',
          'data-mut': true,
          'data-locked': bad.length || warn.length || !included.length || included.length > room ? '1' : null,
          text: included.length + ' 名を登録',
          onClick: function () {
            mutate('importPlayers', { eventId: d.event.id, players: included.map(function (x) { return { name: x.name, affiliation: x.affiliation, rating: x.rating, seed: x.seed }; }) }, function (res) {
              return res.added + ' 名を登録しました。';
            }).then(function (data) {
              if (data) {
                state.ui.csv = null;
                render();
              }
            });
          },
        }),
        el('button', { className: 'btn btn--ghost', type: 'button', text: '取り消す', onClick: function () { state.ui.csv = null; render(); } }),
      ]));
      if (bad.length || warn.length) panel.appendChild(el('p', { className: 'muted small', text: '直す必要がある行・確認が必要な行のチェックを外すと登録できます（外した行は登録しません）。' }));
      return panel;
    }

    /* ---------- 形式（段階の設定） ---------- */

    function renderFormat() {
      var d = state.detail;
      var wrap = el('div', { className: 'stack' });
      wrap.appendChild(
        el('section', { className: 'panel' }, [
          el('h3', { text: '大会の形式' }),
          el('p', { className: 'muted small', text: '大会は「段階」を上から順に進めます。ロビン・リーグ・スイス式・シリーズの順位で次の段階へ進出させるには、進出ルールを設定し、「組み合わせ」タブで進出を確定します（確定の前に、誰がどこへ入るかを確認できます）。' }),
          d.event.config && d.event.config.template ? el('p', { className: 'muted small', text: '作成時の形式: ' + ((formatById(d.event.config.template) || {}).label || d.event.config.template) }) : null,
        ])
      );
      d.stages.forEach(function (st, i) {
        wrap.appendChild(renderStageEditor(st, i));
      });
      var type = el('select', { className: 'input', id: 'add-stage-type' }, ['round_robin', 'league', 'single_elimination', 'double_elimination', 'swiss', 'series'].map(function (k) {
        return el('option', { value: k, text: STAGE_TYPE_LABEL[k] || k });
      }));
      var name = el('input', { className: 'input', id: 'add-stage-name', maxlength: 40, placeholder: '例: 決勝トーナメント' });
      wrap.appendChild(
        el('section', { className: 'panel' }, [
          el('h3', { text: '段階を追加' }),
          el('div', { className: 'row' }, [
            el('label', { className: 'visually-hidden', for: 'add-stage-type', text: '段階の種類' }),
            type,
            el('label', { className: 'visually-hidden', for: 'add-stage-name', text: '段階の名前' }),
            name,
            el('button', {
              className: 'btn btn--primary',
              type: 'button',
              'data-mut': true,
              text: '追加',
              onClick: function () {
                mutate('addStage', { eventId: d.event.id, type: type.value, name: name.value || undefined }, '段階を追加しました。');
              },
            }),
          ]),
        ])
      );
      return wrap;
    }

    /** 段階の入力値（stageRaw の形）を、updateStage へ送る形にする。進出確定後に変えられない項目は送らない */
    function stagePayload(st, v, rev) {
      var cfg = st.config;
      var type = st.type;
      var group = type === 'round_robin' || type === 'league' || type === 'swiss';
      var numbers = function (text) {
        return String(text || '').split(/[,、\s]+/).filter(Boolean).map(Number);
      };
      var p = { stageId: st.id, rev: rev, name: v.name, rule: ruleValue(v.rule) };
      if (type === 'round_robin' || type === 'league') {
        p.cycles = Number(v.cycles);
        if (st.feeds.length) p.distribution = v.distribution;
      }
      if (group) {
        if (!cfg.advanced) {
          p.tiebreakers = v.tiebreakers.slice();
          p.points = v.usePoints ? { win: Number(v.pWin), draw: Number(v.pDraw), loss: Number(v.pLoss) } : null;
          p.walkoverLegs = v.walkoverLegs;
        }
        p.roundLabels = parseLabels(v.labelsText);
      }
      if (type === 'swiss') {
        p.firstRound = v.firstRound;
        p.byePoints = Number(v.byePoints);
        if (!cfg.advanced) p.rounds = Number(v.rounds);
      }
      if ((group || type === 'series') && !cfg.advanced) p.advancement = cloneValue(v.advancement);
      if (type === 'series') {
        p.nightDraw = v.nightDraw;
        if (!cfg.advanced) {
          p.nights = Number(v.nights);
          p.nightPoints = numbers(v.nightPointsText);
          p.tiebreakers = v.tiebreakers.slice();
        }
      }
      if (type === 'single_elimination') {
        p.thirdPlace = !!v.thirdPlace;
        p.drawMode = v.drawMode;
        p.fixedRounds = Number(v.fixedRounds) || 0;
        p.avoidSameGroup = !!v.avoidSameGroup;
        p.maxEntrants = Number(v.maxEntrants) || 0;
        var map = {};
        Object.keys(v.roundBestOf || {}).forEach(function (r) {
          if (v.roundBestOf[r]) map[r] = Number(v.roundBestOf[r]);
        });
        p.roundBestOf = map;
      }
      if (type === 'double_elimination') p.grandFinal = v.grandFinal;
      return p;
    }

    function renderStageEditor(st, index) {
      var d = state.detail;
      var type = st.type;
      var group = type === 'round_robin' || type === 'league' || type === 'swiss';
      var bracket = type === 'single_elimination' || type === 'double_elimination' || type === 'series' || type === 'promotion';
      var cfg = st.config;
      var sec = openSection({
        eventId: d.event.id,
        section: 'stage',
        entityId: st.id,
        base: stageRaw(st),
        baseRev: st.rev,
        saveLabel: 'この段階を保存',
        labels: { name: '段階の名前', rule: '対戦形式', cycles: '総当たりの回数', distribution: '進出者の配り方', tiebreakers: '順位の決め方', usePoints: '勝ち点を使う', pWin: '勝ちの点', pDraw: '引き分けの点', pLoss: '負けの点', walkoverLegs: '不戦勝の Leg 数', labelsText: 'ラウンドの表示名', rounds: '回戦数', firstRound: '1 回戦の組み方', byePoints: '不戦（Bye）の点', advancement: '進出ルール', nights: '節の数', nightPointsText: '順位ポイント', nightDraw: '節の組み合わせ', thirdPlace: '3 位決定戦', drawMode: '表の作り方', fixedRounds: '固定の表で行う回戦数', avoidSameGroup: '同じ予選グループを避ける', maxEntrants: '枠数', roundBestOf: 'ラウンドごとの Best of', grandFinal: 'グランドファイナルの方式' },
      });
      var v = sec.values;
      var sid = function (k) {
        return 'stage-' + st.id + '-' + k;
      };
      var name = el('input', { className: 'input', id: sid('name'), value: v.name, maxlength: 40, 'aria-label': '段階の名前' });
      var rule = ruleInputs('stage-' + st.id, { format: v.rule.format, bestOf: v.rule.bestOf, setBestOf: v.rule.setBestOf || 5, provisional: v.rule.provisional }, { noFixed: bracket });
      var parts = [field('段階の名前', name), rule.node];
      var readers = {
        name: function () {
          return name.value;
        },
        rule: rule.raw,
      };
      var add = function (node) {
        parts.push(node);
      };
      var numIn = function (key, value, min, max, label) {
        return el('input', { className: 'input input--short', id: sid(key), type: 'number', min: min, max: max, value: value === null || value === undefined ? '' : String(value), 'aria-label': label });
      };
      var valueOf = function (node) {
        return function () {
          return node.value;
        };
      };
      var checkedOf = function (node) {
        return function () {
          return node.checked;
        };
      };
      if (type === 'round_robin' || type === 'league') {
        var cycles = el('select', { className: 'input input--short', id: sid('cycles'), 'aria-label': '総当たりの回数' }, [1, 2].map(function (n) {
          return el('option', { value: String(n), text: n + ' 回', selected: String(v.cycles) === String(n) ? true : null });
        }));
        add(field('総当たりの回数（対戦カード作成後は変更不可）', cycles));
        readers.cycles = valueOf(cycles);
        if (st.feeds.length) {
          var dist = el('select', { className: 'input input--auto', id: sid('distribution'), 'aria-label': '進出者の配り方' }, [
            el('option', { value: 'snake', text: '順位の帯ごとに蛇行（同じ進出元の組を分ける）', selected: v.distribution !== 'rank' ? true : null }),
            el('option', { value: 'rank', text: '順位順に A, B, C … と配る', selected: v.distribution === 'rank' ? true : null }),
          ]);
          add(field('前の段階からの進出者の配り方（前の成績は持ち越しません）', dist));
          readers.distribution = valueOf(dist);
        }
      }
      if (group) {
        var tb = tiebreakEditor(v.tiebreakers, cfg.advanced, (d.tiebreakersFor || {})[type], function () { sec.touch(); });
        add(tb.node);
        readers.tiebreakers = tb.value;
        // 勝ち点（F14）。v0.7 までの段階は勝ち点なし（従来の順位）のまま。使うときだけ設定する
        var usePts = el('input', { type: 'checkbox', id: sid('use-points'), checked: !!v.usePoints, disabled: type === 'swiss' || cfg.advanced });
        var pw = numIn('p-win', v.pWin, -99, 99, '勝ちの点');
        var pd = numIn('p-draw', v.pDraw, -99, 99, '引き分けの点');
        var pl = numIn('p-loss', v.pLoss, -99, 99, '負けの点');
        add(
          el('div', { className: 'field' }, [
            el('label', { className: 'check' }, [usePts, ' 勝ち点を使う（順位の決め方に「勝ち点」を入れて使います）']),
            el('div', { className: 'row row--tight' }, [el('span', { text: '勝ち' }), pw, el('span', { text: '引き分け' }), pd, el('span', { text: '負け' }), pl]),
          ])
        );
        readers.usePoints = checkedOf(usePts);
        readers.pWin = valueOf(pw);
        readers.pDraw = valueOf(pd);
        readers.pLoss = valueOf(pl);
        // 監査 PR-11: 進出確定後は順位を変える設定を変えられない（サーバーも拒否する）。取り消せば変えられる
        var wl = el('select', { className: 'input input--auto', id: sid('walkover'), 'aria-label': '不戦勝の Leg 数', disabled: cfg.advanced }, [
          el('option', { value: 'exclude', text: '数えない（既定。実際に投げていないため）', selected: v.walkoverLegs !== 'award' ? true : null }),
          el('option', { value: 'award', text: '勝者に勝利に必要な Leg 数・敗者に 0 として数える', selected: v.walkoverLegs === 'award' ? true : null }),
        ]);
        add(field('不戦勝の試合の Leg 数の扱い（途中棄権・失格はその時点の実際の Leg 数を数えます' + (cfg.advanced ? '。進出確定後は変更不可' : '') + '）', wl));
        readers.walkoverLegs = valueOf(wl);
        var labels = el('textarea', {
          className: 'input',
          id: sid('labels'),
          rows: 3,
          'aria-label': 'ラウンドの表示名',
          placeholder: type === 'league' ? '例: 1: 第1節 11/3' : '例: 1: 1 巡目',
          value: v.labelsText,
        });
        add(field('ラウンドの表示名（1 行に「番号: 表示名」。空欄なら ' + (type === 'league' ? '「第n節」' : type === 'swiss' ? '「第n回戦」' : '「Rn」') + '）', labels));
        readers.labelsText = valueOf(labels);
      }
      if (type === 'swiss') {
        var rounds = numIn('rounds', v.rounds, 1, 15, '回戦数');
        if (cfg.advanced) rounds.disabled = true;
        var first = el('select', { className: 'input input--auto', id: sid('first-round'), 'aria-label': '1 回戦の組み方' }, [
          el('option', { value: 'seed', text: 'シード順（上半分と下半分）', selected: v.firstRound !== 'random' ? true : null }),
          el('option', { value: 'random', text: '抽選', selected: v.firstRound === 'random' ? true : null }),
        ]);
        var byePts = numIn('bye-points', v.byePoints, 0, 99, '不戦（Bye）の点');
        add(el('div', { className: 'stack stack--tight' }, [
          field(cfg.advanced ? '回戦数（進出確定後は変更不可）' : '回戦数', rounds),
          field('1 回戦の組み方', first),
          field('不戦（Bye）の点（Buchholz では不戦を 0 として数えます）', byePts),
          el('p', { className: 'muted small', text: '2 回戦以降は、勝ち点の近い選手どうしを再戦なしで組みます（このアプリの汎用のスイス式で、特定の大会の規則の再現ではありません）。組めないときは理由を表示して条件を緩めます。' }),
        ]));
        readers.rounds = valueOf(rounds);
        readers.firstRound = valueOf(first);
        readers.byePoints = valueOf(byePts);
      }
      if (group || type === 'series') {
        var adv = advancementEditor(st, v.advancement, cfg.advanced, function () { sec.touch(); });
        add(adv.node);
        readers.advancement = adv.value;
      }
      if (type === 'series') {
        var nights = numIn('nights', v.nights, 1, 30, '節の数');
        var np = el('input', { className: 'input', id: sid('night-points'), value: v.nightPointsText, 'aria-label': '節の順位ポイント', disabled: cfg.advanced });
        if (cfg.advanced) nights.disabled = true;
        var nd = el('select', { className: 'input input--auto', id: sid('night-draw'), 'aria-label': '節の組み合わせの決め方' }, [
          el('option', { value: 'random', text: '節ごとに抽選（既定）', selected: v.nightDraw === 'random' ? true : null }),
          el('option', { value: 'standing', text: 'その時点の累計順位でシード', selected: v.nightDraw === 'standing' ? true : null }),
          el('option', { value: 'seed', text: '参加者名簿の順', selected: v.nightDraw === 'seed' ? true : null }),
        ]);
        var tbS = tiebreakEditor(v.tiebreakers, cfg.advanced, (d.tiebreakersFor || {}).series, function () { sec.touch(); });
        add(el('div', { className: 'stack stack--tight' }, [
          field('節の数（中止の節は数に含めたまま、完了の条件から外します' + (cfg.advanced ? '。進出確定後は変更不可' : '') + '）', nights),
          field('順位ポイント（優勝, 準優勝, 準決勝敗退, 準々決勝敗退 …。到達した順位の総点' + (cfg.advanced ? '。進出確定後は変更不可' : '') + '）', np),
          field('節の組み合わせ', nd),
          tbS.node,
        ]));
        readers.nights = valueOf(nights);
        readers.nightPointsText = valueOf(np);
        readers.nightDraw = valueOf(nd);
        readers.tiebreakers = tbS.value;
      }
      if (type === 'single_elimination') {
        var third = el('input', { type: 'checkbox', id: sid('third'), checked: v.thirdPlace });
        add(el('label', { className: 'check' }, [third, ' 3 位決定戦を行う（トーナメント表の作成後は変更不可）']));
        readers.thirdPlace = checkedOf(third);
        var mode = el('select', { className: 'input input--auto', id: sid('draw-mode'), 'aria-label': '表の作り方' }, [
          el('option', { value: 'fixed', text: '最初に表を作る（固定の表）', selected: v.drawMode !== 'redraw' ? true : null }),
          el('option', { value: 'redraw', text: '回戦ごとに抽選する（指定した回戦から）', selected: v.drawMode === 'redraw' ? true : null }),
        ]);
        var fixedRounds = numIn('fixed-rounds', v.fixedRounds, 0, 6, '固定の表で行う回戦数');
        var avoid = el('input', { type: 'checkbox', id: sid('avoid'), checked: v.avoidSameGroup });
        var max = numIn('max-entrants', v.maxEntrants, 0, 128, '決勝の枠数');
        add(el('div', { className: 'stack stack--tight' }, [
          field('表の作り方（トーナメント表の作成後は変更不可）', mode),
          field('回戦ごとに抽選する場合: 固定の表で行う回戦数（0 = 1 回戦から抽選）', fixedRounds),
          el('label', { className: 'check' }, [avoid, ' 同じ予選グループの選手が 1 回戦で当たらないようにする（同じ順位どうしのシードを入れ替えます。両立できないときは理由を表示）']),
          field('枠数（0 = 制限なし。直接出場と進出者の合計がこれを超えたら進出を止めます）', max),
        ]));
        readers.drawMode = valueOf(mode);
        readers.fixedRounds = valueOf(fixedRounds);
        readers.avoidSameGroup = checkedOf(avoid);
        readers.maxEntrants = valueOf(max);
        var rounds2 = eliminationRounds(st);
        var roundSelects = rounds2.map(function (r) {
          var chosen = (v.roundBestOf || {})[String(r.round)] || '';
          var rs = el('select', { className: 'input input--short', id: sid('round-' + r.round), 'aria-label': r.label + ' の Best of' }, [el('option', { value: '', text: '段階の既定' })].concat(
            BEST_OF_CHOICES.map(function (n) {
              return el('option', { value: String(n), text: 'Best of ' + n, selected: String(chosen) === String(n) ? true : null });
            })
          ));
          return { round: r.round, node: el('label', { className: 'field field--inline' }, [el('span', { className: 'field__label', text: r.label }), rs]), sel: rs };
        });
        if (roundSelects.length) {
          parts.push(el('div', { className: 'stack stack--tight' }, [el('span', { className: 'field__label', text: 'ラウンドごとの Best of（例: 決勝だけ長くする）' })].concat(roundSelects.map(function (x) { return x.node; }))));
        } else {
          parts.push(el('p', { className: 'muted small', text: '出場者が決まると、ラウンドごとの Best of を設定できます。' }));
        }
        readers.roundBestOf = function () {
          var map = {};
          roundSelects.forEach(function (x) {
            map[String(x.round)] = x.sel.value;
          });
          return map;
        };
      }
      if (type === 'double_elimination') {
        var gf = el('select', { className: 'input', id: sid('gf'), 'aria-label': 'グランドファイナルの方式' }, [
          el('option', { value: 'reset', text: '敗者側の選手が勝ったら、もう 1 試合（リセット）', selected: v.grandFinal !== 'single' ? true : null }),
          el('option', { value: 'single', text: '1 試合のみ（勝者側の選手もここで負けると 1 敗で敗退）', selected: v.grandFinal === 'single' ? true : null }),
        ]);
        add(field('グランドファイナルの方式（表の作成後は変更不可）', gf));
        readers.grandFinal = valueOf(gf);
      }
      parts.forEach(function (n) {
        sec.fieldset.appendChild(n);
      });
      sec.fieldset.className += ' stack';
      sec.wire(
        function () {
          var out = {};
          Object.keys(readers).forEach(function (k) {
            out[k] = cloneValue(readers[k]());
          });
          return out;
        },
        function (x, dr) {
          return { action: 'updateStage', payload: stagePayload(st, x, dr.baseRev), okMessage: '保存しました。' };
        }
      );
      var head = el('div', { className: 'stage-head' }, [
        el('span', { className: 'badge badge--on', text: index + 1 + '. ' + (STAGE_TYPE_LABEL[type] || type) }),
        st.hasResults ? el('span', { className: 'badge', text: '結果あり' }) : null,
        cfg.advanced ? el('span', { className: 'badge', text: '進出確定済み' }) : null,
      ]);
      // 加減点は別に保存する（理由が必要な記録。段階の設定の下書きには含めない）
      var adjust = group && cfg.points ? adjustmentEditor(st) : null;
      var footer = sec.footer();
      if (d.stages.length > 1) {
        footer.lastChild.appendChild(
          confirmButton('この段階を削除', '本当に削除', function () {
            mutate('deleteStage', { stageId: st.id, rev: st.rev }, '段階を削除しました。');
          })
        );
      }
      return el('section', { className: 'panel stage-editor', 'data-stage-id': st.id }, [
        el('div', { className: 'stack' }, [el('form', { className: 'stack', onSubmit: sec.submit }, [head, sec.fieldset, footer]), adjust]),
      ]);
    }

    /** 手動の加減点（F14）。理由は必須 */
    function adjustmentEditor(st) {
      var d = state.detail;
      var list = (st.config.adjustments || []).map(function (a) {
        return { playerId: a.playerId, points: a.points, reason: a.reason };
      });
      var members = st.entries.map(function (e) {
        return e.playerId;
      });
      var nameOf = {};
      d.players.forEach(function (p) {
        nameOf[p.id] = p.name;
      });
      var box = el('div', { className: 'stack stack--tight adjustments' });
      var draw = function () {
        box.textContent = '';
        box.appendChild(el('span', { className: 'field__label', text: '手動の加減点（理由が必要。記録した時刻と操作者を残します）' }));
        list.forEach(function (a, i) {
          box.appendChild(el('div', { className: 'row row--tight' }, [
            el('span', { className: 'tb-item', text: (nameOf[a.playerId] || '?') + '　' + (a.points > 0 ? '+' : '') + a.points + ' 点　' + a.reason }),
            el('button', { className: 'btn btn--small', type: 'button', text: '外す', disabled: st.config.advanced, onClick: function () { list.splice(i, 1); draw(); } }),
          ]));
        });
        if (st.config.advanced || !members.length) return;
        var who = el('select', { className: 'input input--auto', 'aria-label': '加減点の選手' }, members.map(function (pid) {
          return el('option', { value: pid, text: nameOf[pid] || pid });
        }));
        var pts = el('input', { className: 'input input--tiny', type: 'number', value: '-1', 'aria-label': '加減する点' });
        var reason = el('input', { className: 'input', maxlength: 200, placeholder: '理由', 'aria-label': '加減点の理由' });
        box.appendChild(el('div', { className: 'row row--tight' }, [who, pts, reason, el('button', { className: 'btn btn--small', type: 'button', text: '追加', onClick: function () {
          if (!reason.value.trim() || !Number(pts.value)) {
            toast('error', '0 以外の点と理由を入力してください。');
            return;
          }
          list.push({ playerId: who.value, points: Number(pts.value), reason: reason.value.trim() });
          draw();
        } })]));
        box.appendChild(el('div', { className: 'btn-row' }, [el('button', { className: 'btn', type: 'button', 'data-mut': true, text: '加減点を保存', onClick: function () { mutate('updateStage', { stageId: st.id, rev: st.rev, adjustments: list }, '加減点を保存しました。'); } })]));
      };
      draw();
      return box;
    }

    /** トーナメントのラウンド一覧（表があればその表から、なければ出場者数から） */
    function eliminationRounds(st) {
      if (st.rounds && st.rounds.length) {
        return st.rounds.map(function (r) {
          return { round: r.round, label: r.label };
        });
      }
      var n = st.entries.length;
      if (n < 2) return [];
      var total = Math.ceil(Math.log(n) / Math.LN2);
      var out = [];
      for (var r = 1; r <= total; r++) {
        out.push({ round: r, label: r === total ? '決勝' : r === total - 1 ? '準決勝' : r === total - 2 ? '準々決勝' : r + '回戦' });
      }
      return out;
    }

    function parseLabels(text) {
      var out = {};
      String(text || '')
        .split(/\r?\n/)
        .forEach(function (line) {
          var m = line.match(/^\s*(\d{1,2})\s*[:：]\s*(.+?)\s*$/);
          if (m) out[m[1]] = m[2];
        });
      return out;
    }

    /** 順位の決め方（使う項目と順番） */
    function tiebreakEditor(initial, locked, allowed, onChange) {
      var changed = function () {
        draw();
        if (onChange) onChange();
      };
      var labels = {};
      Object.keys(state.detail.tiebreakerLabels).forEach(function (k) {
        if (!allowed || allowed.indexOf(k) !== -1) labels[k] = state.detail.tiebreakerLabels[k];
      });
      var list = initial.slice();
      var box = el('div', { className: 'stack stack--tight' });
      var draw = function () {
        box.textContent = '';
        box.appendChild(el('span', { className: 'field__label', text: '順位の決め方（上から順に比べ、最後まで並んだら主催者が手動で決めます）' }));
        list.forEach(function (k, i) {
          box.appendChild(
            el('div', { className: 'row row--tight' }, [
              el('span', { className: 'tb-item', text: i + 1 + '. ' + labels[k] }),
              el('button', { className: 'btn btn--small', type: 'button', text: '↑', 'aria-label': labels[k] + ' を上へ', disabled: locked || i === 0, onClick: function () { list.splice(i - 1, 0, list.splice(i, 1)[0]); changed(); } }),
              el('button', { className: 'btn btn--small', type: 'button', text: '↓', 'aria-label': labels[k] + ' を下へ', disabled: locked || i === list.length - 1, onClick: function () { list.splice(i + 1, 0, list.splice(i, 1)[0]); changed(); } }),
              el('button', { className: 'btn btn--small', type: 'button', text: '外す', disabled: locked, onClick: function () { list.splice(i, 1); changed(); } }),
            ])
          );
        });
        var rest = Object.keys(labels).filter(function (k) {
          return list.indexOf(k) === -1;
        });
        if (rest.length && !locked) {
          var sel = el('select', { className: 'input input--auto', 'aria-label': '順位の決め方を追加' }, rest.map(function (k) {
            return el('option', { value: k, text: labels[k] });
          }));
          box.appendChild(el('div', { className: 'row row--tight' }, [sel, el('button', { className: 'btn btn--small', type: 'button', text: '追加', onClick: function () { list.push(sel.value); changed(); } })]));
        }
      };
      draw();
      return {
        node: box,
        value: function () {
          return list.slice();
        },
      };
    }

    /** 進出ルール（何位から何位まで → どの段階へ） */
    function advancementEditor(st, initial, locked, onChange) {
      var d = state.detail;
      var targets = d.stages.filter(function (x) {
        return x.order > st.order;
      });
      var rows = initial.map(function (r) {
        return { fromRank: r.fromRank, toRank: r.toRank, targetStageId: r.targetStageId };
      });
      var box = el('div', { className: 'stack stack--tight' });
      var draw = function () {
        box.textContent = '';
        box.appendChild(el('span', { className: 'field__label', text: st.type === 'series' ? '進出ルール（累計順位 → 次の段階）' : '進出ルール（各グループの順位 → 次の段階）' }));
        if (!targets.length) {
          box.appendChild(el('p', { className: 'muted small', text: '進出先にできる段階（この段階より後の段階）がありません。下の「段階を追加」で追加できます。' }));
          return;
        }
        rows.forEach(function (r, i) {
          var from = el('input', { className: 'input input--tiny', type: 'number', min: 1, max: 99, value: String(r.fromRank), disabled: locked, 'aria-label': '何位から' });
          var to = el('input', { className: 'input input--tiny', type: 'number', min: 1, max: 99, value: r.toRank >= 99 ? '' : String(r.toRank), placeholder: '最下位', disabled: locked, 'aria-label': '何位まで（空欄は最下位まで）' });
          var target = el('select', { className: 'input input--auto', disabled: locked, 'aria-label': '進出先' }, targets.map(function (t) {
            return el('option', { value: t.id, text: t.name, selected: t.id === r.targetStageId ? true : null });
          }));
          var sync = function () {
            r.fromRank = Number(from.value);
            r.toRank = to.value ? Number(to.value) : 99;
            r.targetStageId = target.value;
          };
          [from, to, target].forEach(function (x) {
            x.addEventListener('change', sync);
            x.addEventListener('input', sync);
          });
          sync();
          box.appendChild(
            el('div', { className: 'row row--tight' }, [from, el('span', { text: '位 〜' }), to, el('span', { text: '位 →' }), target, el('button', { className: 'btn btn--small', type: 'button', text: '外す', disabled: locked, onClick: function () { rows.splice(i, 1); draw(); if (onChange) onChange(); } })])
          );
        });
        if (!locked) {
          box.appendChild(
            el('button', {
              className: 'btn btn--small',
              type: 'button',
              text: '進出ルールを追加',
              onClick: function () {
                var last = rows[rows.length - 1];
                var start = last ? Math.min(99, (last.toRank >= 99 ? 1 : last.toRank) + 1) : 1;
                rows.push({ fromRank: start, toRank: start, targetStageId: targets[0].id });
                draw();
                if (onChange) onChange();
              },
            })
          );
        }
      };
      draw();
      return {
        node: box,
        value: function () {
          return rows.map(function (r) {
            return { fromRank: r.fromRank, toRank: r.toRank, targetStageId: r.targetStageId };
          });
        },
      };
    }

    /* ---------- 組み合わせ（グループ・出場者・トーナメント表・進出） ---------- */

    function renderPairing() {
      var st = currentStage();
      var wrap = el('div', { className: 'stack' });
      var sc = stageChips();
      if (sc) wrap.appendChild(el('div', { className: 'panel panel--tight' }, [sc]));
      if (st.type === 'single_elimination' || st.type === 'double_elimination') renderEliminationPairing(st, wrap);
      else if (st.type === 'series') renderSeriesPairing(st, wrap);
      else if (st.type === 'promotion') {
        wrap.appendChild(el('section', { className: 'panel' }, [
          el('h3', { text: st.name }),
          el('p', { className: 'muted', text: '入替戦は、リーグの全試合が確定した後に「期・昇降格」タブの「入替戦を組む」で作ります（上位ディビジョンの下から 2 位 vs 下位ディビジョンの 2 位）。結果は「試合結果」タブで入力します。' }),
          el('button', { className: 'btn', type: 'button', text: '「期・昇降格」タブを開く', onClick: function () { state.tab = 'season'; render(); } }),
        ]));
        return wrap;
      } else renderGroupPairing(st, wrap);
      if (st.config.advancement && st.config.advancement.length) wrap.appendChild(advancementPanel(st));
      return wrap;
    }

    /** 抽選・組分けの方法（F01・F16・F17）。カード作成前だけ。やり直しは確認してから */
    function assignControls(st) {
      var d = state.detail;
      var hasMatches = st.matchCount > 0;
      var ui = state.ui.assign || (state.ui.assign = { method: 'registration', useSeeds: true, useRating: true, spreadAffiliation: true, confirm: false });
      var method = el('select', { className: 'input input--auto', id: 'assign-method', 'aria-label': '割り当ての方法' }, [
        el('option', { value: 'registration', text: '登録順に配る', selected: ui.method === 'registration' ? true : null }),
        el('option', { value: 'random', text: '抽選（ランダム）', selected: ui.method === 'random' ? true : null }),
        el('option', { value: 'balanced', text: '組分け（シード・Rt・所属を考えて配る）', selected: ui.method === 'balanced' ? true : null }),
      ]);
      var seeds = el('input', { type: 'checkbox', checked: ui.useSeeds });
      var rating = el('input', { type: 'checkbox', checked: ui.useRating });
      var aff = el('input', { type: 'checkbox', checked: ui.spreadAffiliation });
      var opts = el('div', { className: 'stack stack--tight', hidden: ui.method === 'registration' }, [
        el('label', { className: 'check', hidden: ui.method !== 'balanced' }, [seeds, ' シードの選手を別々の組へ']),
        el('label', { className: 'check', hidden: ui.method !== 'balanced' }, [rating, ' Rt の高い順に蛇行で配る（Rt 未入力の選手は 0 とせず、その後に抽選で配る）']),
        el('label', { className: 'check' }, [aff, ' 同じ所属の選手をなるべく別の組へ（所属が空欄の選手は対象外）']),
        el('p', { className: 'muted small', text: '優先順位: 組の人数の均衡（人数差 1 以下）→ シードの分散 → Rt の分散 → 所属の分散。下の条件は上の条件を崩さない範囲で整え、分けきれなかった内容は結果に表示します。' }),
      ]);
      var syncUi = function () {
        ui.method = method.value;
        ui.useSeeds = seeds.checked;
        ui.useRating = rating.checked;
        ui.spreadAffiliation = aff.checked;
      };
      [method, seeds, rating, aff].forEach(function (x) {
        x.addEventListener('change', function () {
          syncUi();
          render();
        });
      });
      var assigned = st.entries.length > 0;
      var run = function (confirmRedraw) {
        syncUi();
        mutate('autoAssign', { eventId: d.event.id, stageId: st.id, method: ui.method, useSeeds: ui.useSeeds, useRating: ui.useRating, spreadAffiliation: ui.method !== 'registration' && ui.spreadAffiliation, confirmRedraw: confirmRedraw }, function (r) {
          return r.assigned + ' 名を割り当てました。';
        }).then(function (data) {
          if (data && data.report) state.ui.lastDraw = { stageId: st.id, report: data.report };
          render();
        });
      };
      var label = st.type === 'league' ? '登録選手を全員参加させる' : st.type === 'swiss' ? '登録選手を全員参加させる' : ui.method === 'registration' ? '登録順に自動割当' : ui.method === 'random' ? '抽選する' : '組分けする';
      var buttons = [];
      if (assigned && ui.method !== 'registration') {
        buttons.push(confirmButton('抽選し直す', '今の割り当てを置き換えて抽選する', function () { run(true); }));
      } else {
        buttons.push(el('button', { className: 'btn', type: 'button', 'data-mut': true, 'data-locked': hasMatches ? '1' : null, text: label, onClick: function () { run(false); } }));
      }
      var report = state.ui.lastDraw && state.ui.lastDraw.stageId === st.id ? state.ui.lastDraw.report : st.config.lastDraw && st.config.lastDraw.report;
      return el('div', { className: 'stack stack--tight' }, [
        st.type === 'swiss' ? null : el('div', { className: 'row row--tight' }, [field('割り当ての方法', method)]),
        st.type === 'swiss' ? null : opts,
        el('div', { className: 'btn-row' }, buttons),
        report && report.notes && report.notes.length ? el('ul', { className: 'plain-list draw-report' }, report.notes.map(function (n) { return el('li', { text: n }); })) : null,
        st.config.lastDraw ? el('p', { className: 'muted small', text: '前回の割り当て: ' + { registration: '登録順', random: '抽選', balanced: '組分け' }[st.config.lastDraw.method] + '（' + formatDateTime(st.config.lastDraw.at) + '・' + st.config.lastDraw.by + '）。結果は保存されているので、画面を読み直しても変わりません。' }) : null,
      ]);
    }

    function renderGroupPairing(st, wrap) {
      var d = state.detail;
      var league = st.type === 'league';
      var swiss = st.type === 'swiss';
      var hasMatches = st.matchCount > 0;
      var locked = st.config.advanced;
      var tools = [];
      if (!swiss) {
        var count = el('input', { className: 'input input--short', type: 'number', min: 1, max: 16, value: String(st.groups.length), inputmode: 'numeric', 'aria-label': league ? 'ディビジョン数' : 'グループ数' });
        tools.push(el('span', { text: league ? 'ディビジョン数' : 'グループ数' }), count, el('button', { className: 'btn', type: 'button', 'data-mut': true, 'data-locked': hasMatches ? '1' : null, text: '変更', onClick: function () { mutate('setGroupCount', { eventId: d.event.id, stageId: st.id, count: Number(count.value) }, (league ? 'ディビジョン数' : 'グループ数') + 'を変更しました。'); } }));
      }
      var main = [
        el('h3', { text: st.name + '（' + STAGE_TYPE_LABEL[st.type] + (st.cycles === 2 && !swiss ? '・2 回総当たり' : '') + '）' }),
        tools.length ? el('div', { className: 'row' }, tools) : null,
        assignControls(st),
      ];
      if (swiss) main.push(swissControls(st));
      else {
        main.push(el('div', { className: 'btn-row' }, [el('button', { className: 'btn btn--primary', type: 'button', 'data-mut': true, text: league && st.groups.length === 1 ? '対戦カードを作成' : '全' + (league ? 'ディビジョン' : 'グループ') + 'の対戦カードを作成', onClick: function () { mutate('generateMatches', { eventId: d.event.id, stageId: st.id }, function (r) { return r.created + ' 試合を作成しました。' + (r.skipped && r.skipped.length ? '（対象外: ' + r.skipped.join('、') + '）' : ''); }); } })]));
      }
      if (hasMatches && !swiss) main.push(el('p', { className: 'muted small', text: '対戦カード作成後は、グループ数の変更・自動割当はできません（カードを削除すると再びできます）。' }));
      if (st.feeds.length) main.push(el('p', { className: 'muted small', text: 'この段階には、前の段階から進出者が入ります（進出の確定時に自動で登録されます。前の段階の成績は持ち越しません）。' }));
      wrap.appendChild(el('section', { className: 'panel' }, main));

      // 選手の割り当て
      var groupOf = {};
      st.entries.forEach(function (e) {
        groupOf[e.playerId] = e.groupId;
      });
      var options = [{ id: '', name: league || swiss ? '不参加' : '未割当' }].concat(st.groups);
      var assign = el('section', { className: 'panel' }, [el('h3', { text: league || swiss ? '参加する選手' : '選手の割り当て' })]);
      d.players.forEach(function (p) {
        var sel = el('select', { className: 'input', 'aria-label': p.name + ' のグループ', 'data-mut': true, 'data-locked': locked || (swiss && hasMatches) ? '1' : null }, options.map(function (g) {
          return el('option', { value: g.id, text: g.name, selected: g.id === (groupOf[p.id] || '') ? true : null });
        }));
        sel.addEventListener('change', function () {
          mutate('assignPlayer', { eventId: d.event.id, stageId: st.id, playerId: p.id, groupId: sel.value }, '割り当てを変更しました。');
        });
        assign.appendChild(el('div', { className: 'player-row' }, [el('span', { text: p.name + (p.affiliation ? '（' + p.affiliation + '）' : '') + (p.withdrawn ? '・' + (p.withdrawn.kind === 'disqualified' ? '失格' : '棄権') : '') }), sel]));
      });
      if (!d.players.length) assign.appendChild(el('p', { className: 'muted', text: '選手が登録されていません。' }));
      wrap.appendChild(assign);

      st.groups.forEach(function (g) {
        wrap.appendChild(renderGroupCard(st, g));
      });
    }

    /** スイス式: 次の回戦を組む・最新の回戦の削除・組み合わせの記録（緩めた条件と理由） */
    function swissControls(st) {
      var d = state.detail;
      var generated = st.swiss ? st.swiss.generated : 0;
      var g = st.groups[0];
      var latestOpen = g ? g.matches.filter(function (m) { return m.round === generated && m.status !== 'final' && m.status !== 'bye'; }).length : 0;
      var log = (st.swiss && st.swiss.log) || [];
      var relaxText = function (r) {
        return r.detail || r.rule;
      };
      return el('div', { className: 'stack stack--tight swiss-controls' }, [
        el('p', { text: generated + ' / ' + st.config.rounds + ' 回戦を組みました。' + (latestOpen ? '第' + generated + '回戦の未確定が ' + latestOpen + ' 試合あります。' : '') }),
        el('div', { className: 'btn-row' }, [
          el('button', { className: 'btn btn--primary', type: 'button', 'data-mut': true, 'data-locked': generated >= st.config.rounds || latestOpen || !st.entries.length || st.config.advanced ? '1' : null, text: '第' + (generated + 1) + '回戦を組む', onClick: function () { mutate('generateSwissRound', { eventId: d.event.id, stageId: st.id }, function (r) { return '第' + r.round + '回戦を組みました（' + r.created + ' 試合' + (r.bye ? '・不戦 ' + r.bye : '') + '）。' + (r.relaxed && r.relaxed.length ? '条件を緩めました: ' + r.relaxed.map(relaxText).join(' / ') : ''); }); } }),
          generated ? confirmButton('第' + generated + '回戦の組み合わせを削除', '本当に削除（始まっていない場合のみ）', function () { mutate('deleteSwissRound', { eventId: d.event.id, stageId: st.id }, '組み合わせを削除しました。'); }) : null,
        ]),
        el('p', { className: 'muted small', text: '前の回戦がすべて確定してから押してください（自動では組みません）。後の回戦を組んだ後に前の回戦を訂正するときは、先に最新の回戦の組み合わせを削除します。' }),
        log.length
          ? el('details', { className: 'swiss-log' }, [
              el('summary', { text: '組み合わせの記録（' + log.length + ' 回戦）' }),
              el('ul', { className: 'plain-list' }, log.map(function (l) {
                return el('li', { text: '第' + l.round + '回戦（' + formatDateTime(l.at) + '）' + (l.bye ? '・不戦: ' + l.bye : '') + (l.relaxed && l.relaxed.length ? '・緩めた条件: ' + l.relaxed.map(relaxText).join(' / ') : '・すべての条件を満たしました') + (l.rematches && l.rematches.length ? '・再戦: ' + l.rematches.join('、') : '') });
              })),
            ])
          : null,
      ]);
    }

    function renderGroupCard(st, g) {
      var d = state.detail;
      var name = el('input', { className: 'input', value: g.name, maxlength: 40, 'aria-label': 'グループ名' });
      var nameOf = {};
      g.players.forEach(function (p) {
        nameOf[p.id] = p.name;
      });
      var anyTied = g.standings.some(function (r) {
        return r.tied;
      });
      var manualSet = st.entries.some(function (e) {
        return e.groupId === g.id && e.manualOrder;
      });
      var sets = st.rule && st.rule.format === 'sets';
      var pts = g.standings.some(function (r) {
        return r.points !== undefined;
      });
      var swiss = st.type === 'swiss';
      var draws = g.standings.some(function (r) {
        return r.drawn;
      });
      var heads = ['順位', '選手'].concat(pts ? ['勝ち点'] : []).concat(['勝-' + (draws ? '分-' : '') + '敗']).concat(swiss ? ['Buchholz'] : []).concat(['Leg 得-失']).concat(sets ? ['セット 得-失'] : []);
      var table = el('div', { className: 'table-wrap' }, [
        el('table', { className: 'table' }, [
          el('thead', null, [el('tr', null, heads.map(function (h) { return el('th', { scope: 'col', text: h }); }))]),
          el('tbody', null, g.standings.map(function (r) {
            return el('tr', null, [
              el('td', { text: (r.tied ? '=' : '') + r.rank }),
              el('th', { scope: 'row', text: nameOf[r.playerId] || '' }),
            ].concat(pts ? [el('td', { text: String(r.points) + (r.adjustment ? '（加減 ' + (r.adjustment > 0 ? '+' : '') + r.adjustment + '）' : '') })] : []).concat([
              el('td', { text: r.won + '-' + (draws ? (r.drawn || 0) + '-' : '') + r.lost }),
            ]).concat(swiss ? [el('td', { text: String(r.buchholz || 0) })] : []).concat([
              el('td', { text: r.legsFor + '-' + r.legsAgainst }),
            ]).concat(sets ? [el('td', { text: r.setsFor + '-' + r.setsAgainst })] : []));
          })),
        ]),
      ]);
      var parts = [
        el('div', { className: 'row' }, [name, el('button', { className: 'btn', type: 'button', 'data-mut': true, text: '名前を保存', onClick: function () { mutate('renameGroup', { groupId: g.id, rev: g.rev, name: name.value }, '保存しました。'); } })]),
        g.players.length ? table : el('p', { className: 'muted', text: '選手がいません。' }),
        el('p', { className: 'muted small', text: (g.complete ? '全試合確定。' : '確定した試合だけで数えた暫定順位です。') + '「=」は同順位。対戦カード: ' + g.progress.total + ' 試合' }),
      ];
      if ((anyTied || manualSet) && !st.config.advanced) parts.push(manualOrderEditor(st, g, nameOf));
      if (st.type !== 'swiss') {
        parts.push(
          el('div', { className: 'btn-row' }, [
            el('button', { className: 'btn', type: 'button', 'data-mut': true, 'data-locked': g.progress.total > 0 ? '1' : null, text: '対戦カードを作成', onClick: function () { mutate('generateMatches', { eventId: d.event.id, stageId: st.id, groupId: g.id }, function (r) { return r.created + ' 試合を作成しました。'; }); } }),
            g.progress.total > 0 ? confirmButton('対戦カードを削除', '本当に削除', function () { mutate('clearMatches', { eventId: d.event.id, groupId: g.id }, '対戦カードを削除しました。'); }) : null,
          ])
        );
      }
      return el('section', { className: 'panel' }, [el('div', { className: 'stack' }, parts)]);
    }

    /** 同順位の選手の並びを手で決める（↑↓で並べて保存）。シリーズは段階全体で決める（g が null） */
    function manualOrderEditor(st, g, nameOf) {
      var d = state.detail;
      var standings = g ? g.standings : st.standings;
      var server = standings.map(function (r) {
        return r.playerId;
      });
      // 元にした順位: 並びだけでなく順位と同順位も（並びが同じでも、別の同順位を決める順番として使わない。Codex 監査 B-15）
      var baseKey = standings
        .map(function (r) {
          return r.playerId + '@' + r.rank + (r.tied ? 't' : '');
        })
        .join(',');
      var order = server.slice();
      var scope = g ? { groupId: g.id } : {};
      // 並べ替えた順番は保存するまで画面の記憶に残す（別のタブの保存などの描き直しで消さない。Codex 監査 B-10）。
      // 元にした順位が変わっていたら使わずに、並べ替えた順番を見せて確かめてもらう
      var key = [d.event.id, st.id, g ? g.id : ''].join('|');
      var drafts = (state.ui.orderDrafts = state.ui.orderDrafts || {});
      var dr = drafts[key];
      if (dr && dr.actor !== draftOwner()) dr = null;
      var stale = null;
      if (dr && dr.base === baseKey) order = dr.order.slice();
      else if (dr) stale = dr;
      var remember = function () {
        drafts[key] = { actor: draftOwner(), base: baseKey, order: order.slice() };
      };
      var box = el('div', { className: 'stack stack--tight manual-order' });
      var draw = function () {
        box.textContent = '';
        box.appendChild(el('span', { className: 'field__label', text: '手動で順位を決める（設定した決め方で決まらない場合。上から 1 位）' }));
        if (stale) {
          box.appendChild(
            el('div', { className: 'match-editor__queue-box', role: 'alert' }, [
              el('p', { className: 'error small', text: '別の画面で順位が変わったため、並べ替えた順番（保存していません）を使っていません: ' + stale.order.map(function (pid, i) { return i + 1 + '. ' + (nameOf[pid] || '（不明）'); }).join('、') + '。今の順位を確かめて、必要なら並べ直してください。' }),
              el('div', { className: 'btn-row' }, [el('button', { className: 'btn btn--small', type: 'button', text: '閉じる', onClick: function () { delete drafts[key]; stale = null; draw(); } })]),
            ])
          );
        }
        order.forEach(function (pid, i) {
          box.appendChild(
            el('div', { className: 'row row--tight' }, [
              el('span', { className: 'tb-item', text: i + 1 + '. ' + nameOf[pid] }),
              el('button', { className: 'btn btn--small', type: 'button', text: '↑', 'aria-label': nameOf[pid] + ' を上へ', disabled: i === 0, onClick: function () { order.splice(i - 1, 0, order.splice(i, 1)[0]); stale = null; remember(); draw(); } }),
              el('button', { className: 'btn btn--small', type: 'button', text: '↓', 'aria-label': nameOf[pid] + ' を下へ', disabled: i === order.length - 1, onClick: function () { order.splice(i + 1, 0, order.splice(i, 1)[0]); stale = null; remember(); draw(); } }),
            ])
          );
        });
        var done = function (data) {
          if (data) delete drafts[key];
        };
        box.appendChild(
          el('div', { className: 'btn-row' }, [
            // 元にした順位が変わった並べ替えの確かめ中は保存させない（setBusy が戻しても押せないよう data-locked。Codex 監査 B-11）
            el('button', { className: 'btn', type: 'button', 'data-mut': true, 'data-locked': stale ? '1' : null, disabled: !!stale, text: 'この順番で決める', onClick: function () { if (stale || queuePending(d.event.id) || manualOrderOutdated(d.event.id)) return; mutate('setManualOrder', Object.assign({ eventId: d.event.id, stageId: st.id, playerIds: order.slice() }, scope), '順位を決めました。').then(done); } }),
            el('button', { className: 'btn btn--ghost', type: 'button', 'data-mut': true, text: '手動の順位を解除', onClick: function () { mutate('setManualOrder', Object.assign({ eventId: d.event.id, stageId: st.id, playerIds: [] }, scope), '解除しました。').then(done); } }),
          ])
        );
      };
      draw();
      return box;
    }

    /** 進出（F18 など）: 確認してから確定する。境目の同順位は手動で決めるまで止まる */
    function advancementPanel(st) {
      var d = state.detail;
      var targetName = function (id) {
        var t = d.stages.filter(function (x) {
          return x.id === id;
        })[0];
        return t ? t.name : '（不明）';
      };
      var locked = st.config.advanced;
      var pv = state.ui.advPreview && state.ui.advPreview.stageId === st.id ? state.ui.advPreview.data : null;
      var panel = el('section', { className: 'panel' }, [
        el('h3', { text: '次の段階への進出' }),
        el('ul', { className: 'plain-list' }, st.config.advancement.map(function (r) {
          return el('li', { text: (st.type === 'series' ? '累計 ' : st.groups && st.groups.length > 1 ? '各グループ ' : '') + r.fromRank + '位〜' + (r.toRank >= 99 ? '最下位' : r.toRank + '位') + ' → ' + targetName(r.targetStageId) });
        })),
      ]);
      if (locked) {
        panel.appendChild(el('p', { text: '進出確定済み（' + formatDateTime(st.config.advancedAt) + '）。進出先の出場者に登録されています。' }));
        panel.appendChild(el('div', { className: 'btn-row' }, [confirmButton('進出を取り消す', '本当に取り消す', function () { mutate('undoAdvancement', { eventId: d.event.id, stageId: st.id }, '進出を取り消しました。'); })]));
        return panel;
      }
      panel.appendChild(el('p', { className: 'muted small', text: st.complete ? 'この段階は終わっています。「進出を確認」で誰がどこへ入るかを確かめてから確定してください。' : 'この段階が終わると（' + ((st.completion && st.completion.reason) || '') + '）進出を確定できます。' }));
      panel.appendChild(el('div', { className: 'btn-row' }, [
        el('button', {
          className: 'btn',
          type: 'button',
          'data-locked': st.complete ? null : '1',
          'data-mut': true,
          text: '進出を確認',
          onClick: function () {
            // 保存していない試合結果があるうちは確認させない（保存前の順位で確認した進出を確定させない）
            if (queuePending(d.event.id)) return;
            var epoch = advPreviewEpoch;
            api
              .query('previewAdvancement', { eventId: d.event.id, stageId: st.id })
              .then(function (res) {
                if (epoch !== advPreviewEpoch) return; // 確認を読み込んでいる間に試合結果が変わった
                state.ui.advPreview = { stageId: st.id, data: res };
                render();
              })
              .catch(handleError);
          },
        }),
      ]));
      if (pv) {
        if (!pv.ok) {
          panel.appendChild(el('p', { className: 'error', text: pv.message }));
        } else {
          pv.targets.forEach(function (t) {
            panel.appendChild(el('h4', { text: '→ ' + t.name + '（' + t.rows.length + ' 人）' }));
            t.notes.forEach(function (n) {
              panel.appendChild(el('p', { className: 'muted small', text: n }));
            });
            panel.appendChild(el('ol', { className: 'plain-list' }, t.rows.map(function (r) {
              return el('li', { text: (r.group ? r.group + '・' : '') + (t.type === 'single_elimination' || t.type === 'double_elimination' ? 'シード ' + r.seed + '　' : '') + r.name + '（' + [r.label, r.kept ? '確定済み・変更なし' : ''].filter(Boolean).join('・') + '）' });
            })));
          });
          panel.appendChild(el('div', { className: 'btn-row' }, [
            el('button', { className: 'btn btn--primary', type: 'button', 'data-mut': true, text: 'この内容で順位を確定して進出させる', onClick: function () { if (!state.ui.advPreview) { toast('error', '確認の後に試合結果が変わりました。もう一度「進出を確認」を押してください。'); render(); return; } if (queuePending(d.event.id)) { invalidateAdvPreview(); render(); return; } mutate('confirmAdvancement', { eventId: d.event.id, stageId: st.id }, function (r) { return r.advanced + ' 名が進出しました。'; }).then(function () { state.ui.advPreview = null; render(); }); } }),
            el('button', { className: 'btn btn--ghost', type: 'button', text: 'やめる', onClick: function () { state.ui.advPreview = null; render(); } }),
          ]));
        }
      }
      return panel;
    }

    /** ポイントシリーズ: 参加者名簿・節ごとの参加者・組み合わせ・中止・累計順位 */
    function renderSeriesPairing(st, wrap) {
      var d = state.detail;
      var nameOf = {};
      d.players.forEach(function (p) {
        nameOf[p.id] = p.name;
      });
      var cfg = st.config;
      wrap.appendChild(el('section', { className: 'panel' }, [
        el('h3', { text: st.name + '（ポイントシリーズ・' + st.planned + ' 節）' }),
        el('p', { className: 'muted small', text: '各節の順位ポイント: ' + cfg.nightPoints.map(function (n, i) { return ['優勝', '準優勝', '準決勝敗退', '準々決勝敗退'][i] ? ['優勝', '準優勝', '準決勝敗退', '準々決勝敗退'][i] + ' ' + n : 'それ以前の敗退 ' + n; }).join('・') + '。到達した順位の総点で、勝った回戦の点を足し合わせません。節の組み合わせ: ' + { random: '節ごとに抽選', standing: '累計順位でシード', seed: '名簿の順' }[cfg.nightDraw] + '。' }),
        el('p', null, ['参加者名簿: ' + st.roster.length + ' 名']),
        assignControls(st),
      ]));
      var standing = el('section', { className: 'panel' }, [el('h3', { text: '累計順位（確定した節のみ。途中の節は暫定）' })]);
      if (st.standings.length) {
        standing.appendChild(el('div', { className: 'table-wrap' }, [
          el('table', { className: 'table' }, [
            el('thead', null, [el('tr', null, ['順位', '選手', '累計', '暫定', '節優勝'].concat(st.nights.map(function (n, i) { return String(i + 1); })).map(function (h) { return el('th', { scope: 'col', text: h }); }))]),
            el('tbody', null, st.standings.map(function (r) {
              return el('tr', null, [
                el('td', { text: (r.tied ? '=' : '') + r.rank }),
                el('th', { scope: 'row', text: nameOf[r.playerId] || '' }),
                el('td', { text: String(r.points) }),
                el('td', { text: r.provisionalPoints ? '+' + r.provisionalPoints : '' }),
                el('td', { text: String(r.nightWins || 0) }),
              ].concat(r.nights.map(function (v) { return el('td', { text: v === null ? '' : String(v) }); })));
            })),
          ]),
        ]));
        if (st.standings.some(function (r) { return r.tied; }) && !cfg.advanced) standing.appendChild(manualOrderEditor(st, null, nameOf));
      } else {
        standing.appendChild(el('p', { className: 'muted', text: '参加者名簿を登録してください。' }));
      }
      wrap.appendChild(standing);
      st.nights.forEach(function (n) {
        wrap.appendChild(nightCard(st, n, nameOf));
      });
    }

    function nightCard(st, n, nameOf) {
      var d = state.detail;
      var statusText = { planned: '未準備', ready: '組み合わせ前', drawn: '組み合わせ済み', running: '進行中', complete: '終了', cancelled: '中止' }[n.status];
      var parts = [
        el('div', { className: 'stage-head' }, [el('h3', { text: n.name + (n.date ? '（' + n.date.replace(/-/g, '/') + '）' : '') }), el('span', { className: 'badge' + (n.status === 'complete' ? ' badge--on' : ''), text: statusText })]),
      ];
      if (n.status === 'cancelled') {
        parts.push(el('p', { className: 'muted small', text: '中止（点なし）' + (n.cancelReason ? ': ' + n.cancelReason : '') }));
        parts.push(el('div', { className: 'btn-row' }, [el('button', { className: 'btn', type: 'button', 'data-mut': true, text: '中止を取り消す', onClick: function () { mutate('cancelNight', { eventId: d.event.id, groupId: n.id, rev: n.rev, undo: true }, '中止を取り消しました。'); } })]));
        return el('section', { className: 'panel night-card night-card--cancelled' }, [el('div', { className: 'stack stack--tight' }, parts)]);
      }
      var date = el('input', { className: 'input input--auto', type: 'date', value: n.date || '', 'aria-label': n.name + ' の開催日' });
      parts.push(el('div', { className: 'row row--tight' }, [field('開催日', date), el('button', { className: 'btn btn--small', type: 'button', 'data-mut': true, text: '保存', onClick: function () { mutate('updateNight', { eventId: d.event.id, groupId: n.id, rev: n.rev, date: date.value }, '保存しました。'); } })]));
      var hasMatches = n.rounds.length > 0;
      if (!hasMatches) {
        var chosen = n.participants.length ? n.participants.map(function (p) { return p.id; }) : st.roster.map(function (p) { return p.id; });
        var boxes = st.roster.map(function (p) {
          return el('label', { className: 'check check--inline' }, [el('input', { type: 'checkbox', value: p.id, checked: chosen.indexOf(p.id) !== -1 }), p.name]);
        });
        parts.push(el('div', { className: 'field' }, [el('span', { className: 'field__label', text: 'この節の参加者（' + (n.participants.length ? '指定あり' : '名簿の全員') + '）' }), el('div', { className: 'row row--tight' }, boxes)]));
        parts.push(el('div', { className: 'btn-row' }, [
          el('button', { className: 'btn', type: 'button', 'data-mut': true, text: '参加者を保存', onClick: function () {
            var ids = boxes.map(function (b) { return b.firstChild; }).filter(function (c) { return c.checked; }).map(function (c) { return c.value; });
            mutate('setNightParticipants', { eventId: d.event.id, groupId: n.id, playerIds: ids }, '参加者を保存しました。');
          } }),
          el('button', { className: 'btn btn--primary', type: 'button', 'data-mut': true, 'data-locked': st.config.advanced ? '1' : null, text: 'この節の組み合わせを作る', onClick: function () { mutate('generateNight', { eventId: d.event.id, groupId: n.id }, function (r) { return r.created + ' 試合の組み合わせを作りました。'; }); } }),
        ]));
        var cancelReason = el('input', { className: 'input', maxlength: 200, placeholder: '中止の理由（運営画面だけに表示）', 'aria-label': n.name + ' の中止の理由' });
        parts.push(el('div', { className: 'row row--tight' }, [
          cancelReason,
          confirmButton('この節を中止', '中止（点なし）にする', function () {
            if (!cancelReason.value.trim()) {
              toast('error', '中止の理由を入力してください。');
              return;
            }
            mutate('cancelNight', { eventId: d.event.id, groupId: n.id, rev: n.rev, reason: cancelReason.value }, '中止にしました。');
          }),
        ]));
      } else {
        parts.push(el('p', { className: 'muted small', text: n.participants.length + ' 人・' + n.progress.final + ' / ' + n.progress.total + ' 試合確定' + (n.champion ? '・優勝 ' + n.champion.name : '') }));
        n.rounds.forEach(function (r) {
          parts.push(el('h4', { text: r.label }));
          parts.push(el('ul', { className: 'plain-list' }, r.matches.map(function (m) {
            return el('li', { text: (m.p1.name || '（未定）') + ' vs ' + (m.p2.name || '（未定）') + '　' + MATCH_STATUS_LABEL[m.status] });
          })));
        });
        if (!n.progress.final && !n.progress.live) parts.push(el('div', { className: 'btn-row' }, [confirmButton('組み合わせを削除', '本当に削除', function () { mutate('clearNight', { eventId: d.event.id, groupId: n.id }, '組み合わせを削除しました。'); })]));
      }
      return el('section', { className: 'panel night-card' }, [el('div', { className: 'stack stack--tight' }, parts)]);
    }

    /** トーナメント・ダブルエリミ: 出場者とシード（途中回戦から出場・直接出場）、表のプレビュー・作成、回戦ごとの抽選 */
    function renderEliminationPairing(st, wrap) {
      var d = state.detail;
      var de = st.type === 'double_elimination';
      var cfg = st.config;
      var hasBracket = st.matchCount > 0;
      var nameOf = {};
      d.players.forEach(function (p) {
        nameOf[p.id] = p.name;
      });
      var info = {};
      st.entries.forEach(function (e) {
        info[e.playerId] = e;
      });
      if (!state.entrantDraft[st.id]) {
        state.entrantDraft[st.id] = st.entries
          .slice()
          .sort(function (a, b) {
            return (a.seed || 0) - (b.seed || 0);
          })
          .map(function (e) {
            return { playerId: e.playerId, startRound: e.startRound || 1, direct: !!e.direct };
          });
      }
      var draft = state.entrantDraft[st.id];
      var saved = st.entries
        .slice()
        .sort(function (a, b) {
          return (a.seed || 0) - (b.seed || 0);
        })
        .map(function (e) {
          return e.playerId + ':' + (e.startRound || 1) + ':' + (e.direct ? 1 : 0);
        });
      var dirty = draft.map(function (x) { return x.playerId + ':' + x.startRound + ':' + (x.direct ? 1 : 0); }).join(',') !== saved.join(',');
      var head = el('section', { className: 'panel' }, [
        el('h3', { text: st.name + '（' + (de ? 'ダブルエリミネーション・グランドファイナル: ' + (cfg.grandFinal === 'single' ? '1 試合のみ' : 'リセットあり') : 'トーナメント' + (cfg.thirdPlace ? '・3 位決定戦あり' : '') + (cfg.drawMode === 'redraw' ? '・回戦ごとに抽選' : '')) + '）' }),
        st.feeds.length ? el('p', { className: 'muted small', text: 'この段階には、前の段階の順位から進出者が自動で入ります（シード順は 直接出場 → 各組 1 位 → 2 位 … の順）。必要なら下で並べ替えてから保存してください。' }) : null,
        el('p', { className: 'muted small', text: de ? '上から順にシード 1, 2, 3 … です。勝者側は通常のトーナメントと同じ配置で、負けた選手は敗者側へ移ります（早い再戦を減らすよう入る順番を回戦ごとに変えます）。' : '上から順にシード 1, 2, 3 … です。1 位と 2 位が決勝まで当たらない標準の配置で、人数が 2 のべき乗に満たない分は上位シードが不戦勝（次の回戦から出場）になります。「n 回戦から」を選んだシードは、その回戦から出場します（不戦勝とは別に表示します）。' }),
      ]);
      wrap.appendChild(head);
      var maxRound = Math.max(1, Math.ceil(Math.log(Math.max(2, draft.length)) / Math.LN2));
      var list = el('section', { className: 'panel' }, [el('h3', { text: '出場者とシード（' + draft.length + ' 名' + (cfg.maxEntrants ? ' / 枠 ' + cfg.maxEntrants : '') + '）' })]);
      draft.forEach(function (x, i) {
        var pid = x.playerId;
        var src = info[pid] && info[pid].source;
        var round = el('select', { className: 'input input--auto', 'aria-label': (nameOf[pid] || '') + ' の出場する回戦', disabled: hasBracket || de }, [1, 2, 3, 4].filter(function (r) { return r <= maxRound; }).map(function (r) {
          return el('option', { value: String(r), text: r === 1 ? '1 回戦から' : r + ' 回戦から', selected: x.startRound === r ? true : null });
        }));
        round.addEventListener('change', function () {
          x.startRound = Number(round.value);
          render();
        });
        var direct = el('input', { type: 'checkbox', checked: x.direct, disabled: hasBracket, 'aria-label': (nameOf[pid] || '') + ' を直接出場にする' });
        direct.addEventListener('change', function () {
          x.direct = direct.checked;
          render();
        });
        list.appendChild(
          el('div', { className: 'row row--tight seed-row' }, [
            el('span', { className: 'seed-no', text: String(i + 1) }),
            el('span', { className: 'tb-item', text: (nameOf[pid] || '（不明）') + (src ? '（' + src + '）' : '') }),
            de ? null : round,
            el('label', { className: 'check check--inline' }, [direct, '直接出場']),
            el('button', { className: 'btn btn--small', type: 'button', text: '↑', 'aria-label': (nameOf[pid] || '') + ' を上へ', disabled: hasBracket || i === 0, onClick: function () { draft.splice(i - 1, 0, draft.splice(i, 1)[0]); render(); } }),
            el('button', { className: 'btn btn--small', type: 'button', text: '↓', 'aria-label': (nameOf[pid] || '') + ' を下へ', disabled: hasBracket || i === draft.length - 1, onClick: function () { draft.splice(i + 1, 0, draft.splice(i, 1)[0]); render(); } }),
            el('button', { className: 'btn btn--small', type: 'button', text: '外す', disabled: hasBracket, onClick: function () { draft.splice(i, 1); render(); } }),
          ])
        );
      });
      var rest = d.players.filter(function (p) {
        return !draft.some(function (x) { return x.playerId === p.id; });
      });
      if (!hasBracket) {
        if (rest.length) {
          var sel = el('select', { className: 'input', 'aria-label': '出場者を追加' }, rest.map(function (p) {
            return el('option', { value: p.id, text: p.name });
          }));
          list.appendChild(
            el('div', { className: 'row row--tight' }, [
              sel,
              el('button', { className: 'btn btn--small', type: 'button', text: '追加', onClick: function () { draft.push({ playerId: sel.value, startRound: 1, direct: st.feeds.length > 0 }); render(); } }),
              el('button', { className: 'btn btn--small', type: 'button', text: '登録選手を全員追加', onClick: function () { rest.forEach(function (p) { draft.push({ playerId: p.id, startRound: 1, direct: false }); }); render(); } }),
            ])
          );
        }
        if (st.feeds.length) list.appendChild(el('p', { className: 'muted small', text: '「直接出場」は前の段階を経ずに決勝から出る選手です（例: 招待選手）。前の段階の参加者は直接出場にできません。進出を確定しても直接出場の選手は残ります。' }));
        list.appendChild(
          el('div', { className: 'btn-row' }, [
            el('button', { className: 'btn btn--primary', type: 'button', 'data-mut': true, 'data-locked': dirty ? null : '1', text: '出場者とシードを保存', onClick: function () { mutate('setEntrants', { eventId: d.event.id, stageId: st.id, entrants: draft.map(function (x) { return { playerId: x.playerId, startRound: x.startRound, direct: x.direct }; }) }, '保存しました。').then(function (data) {
              // 監査 PR-14: 下書きを消すのは保存できたときだけ（保存されなかった・確認できない・ログインが切れたときは残す）
              if (!data) return;
              delete state.entrantDraft[st.id];
              render();
            }); } }),
            dirty ? el('button', { className: 'btn btn--ghost', type: 'button', text: '変更を取り消す', onClick: function () { delete state.entrantDraft[st.id]; render(); } }) : null,
          ])
        );
      }
      wrap.appendChild(list);

      var bracket = el('section', { className: 'panel' }, [el('h3', { text: de ? '表（勝者側・敗者側・グランドファイナル）' : 'トーナメント表' })]);
      if (hasBracket) {
        stageSections(st).forEach(function (sec) {
          bracket.appendChild(el('h4', { text: sec.name }));
          bracket.appendChild(el('ul', { className: 'plain-list' }, sec.matches.map(function (m) {
            return el('li', { text: (sec.matches.length > 1 || m.label !== sec.name ? m.label + '：' : '') + (m.p1.name || '（未定）') + ' vs ' + (m.p2.name || '（未定）') + '　' + (MATCH_STATUS_LABEL[m.status] || m.status) });
          })));
        });
        var btns = [confirmButton('トーナメント表を削除', '本当に削除', function () { mutate('clearBracket', { eventId: d.event.id, stageId: st.id }, 'トーナメント表を削除しました。'); })];
        if (cfg.drawMode === 'redraw' && !de) {
          btns.unshift(
            el('button', { className: 'btn btn--primary', type: 'button', 'data-mut': true, text: '次の回戦を抽選', onClick: function () { mutate('drawNextRound', { eventId: d.event.id, stageId: st.id }, function (r) { return r.round + ' 回戦を抽選しました（' + r.created + ' 試合）。'; }); } }),
            confirmButton('最新の回戦の抽選をやり直す', '本当にやり直す（始まっていない場合のみ）', function () { mutate('drawNextRound', { eventId: d.event.id, stageId: st.id, redo: true }, '抽選をやり直しました（前の抽選は履歴に残ります）。'); })
          );
          bracket.appendChild(el('p', { className: 'muted small', text: '前の回戦の結果がすべて確定してから「次の回戦を抽選」を押してください（自動では抽選しません）。抽選の結果は保存されるので、画面を読み直しても変わりません。' }));
        }
        bracket.appendChild(el('div', { className: 'btn-row' }, btns));
      } else {
        var pv = state.ui.bracketPreview && state.ui.bracketPreview.stageId === st.id ? state.ui.bracketPreview.data : null;
        bracket.appendChild(el('p', { className: 'muted small', text: dirty ? '先に「出場者とシードを保存」を押してください。' : saved.length < 2 ? '出場者が 2 名以上必要です。' : saved.length + ' 名で表を作成します。作成の前に「表を確認」で 1 回戦の組み合わせと注意点を確かめられます。' }));
        bracket.appendChild(el('div', { className: 'btn-row' }, [
          el('button', { className: 'btn', type: 'button', 'data-locked': dirty || saved.length < 2 ? '1' : null, 'data-mut': true, text: '表を確認', onClick: function () {
            api.query('previewBracket', { eventId: d.event.id, stageId: st.id }).then(function (res) { state.ui.bracketPreview = { stageId: st.id, data: res }; render(); }).catch(handleError);
          } }),
          el('button', { className: 'btn btn--primary', type: 'button', 'data-mut': true, 'data-locked': dirty || saved.length < 2 ? '1' : null, text: cfg.drawMode === 'redraw' && !de && !cfg.fixedRounds ? '1 回戦を抽選して表を作成' : 'トーナメント表を作成', onClick: function () { mutate('generateBracket', { eventId: d.event.id, stageId: st.id }, function (r) { return r.created + (de ? ' 試合のダブルエリミネーション表を作成しました。' : ' 試合のトーナメント表を作成しました。'); }).then(function () { state.ui.bracketPreview = null; }); } }),
        ]));
        if (pv) {
          pv.problems.forEach(function (msg) {
            bracket.appendChild(el('p', { className: 'error small', text: msg }));
          });
          pv.notes.forEach(function (msg) {
            bracket.appendChild(el('p', { className: 'muted small', text: msg }));
          });
          if (pv.ok) bracket.appendChild(el('p', { className: 'small', text: '試合数: ' + pv.matchCount + (de && cfg.grandFinal === 'reset' ? '（リセットの決勝を含む。行わないこともあります）' : '') }));
          if (pv.firstRound.length) {
            bracket.appendChild(el('h4', { text: '1 回戦' }));
            bracket.appendChild(el('ul', { className: 'plain-list' }, pv.firstRound.map(function (m) { return el('li', { text: m.p1 + ' vs ' + m.p2 }); })));
          }
          if (pv.drawnAtCreate) bracket.appendChild(el('p', { className: 'muted small', text: '1 回戦は作成するときに抽選します。' }));
          if (pv.schedule) bracket.appendChild(el('p', { className: 'muted small', text: '各回戦の出場人数: ' + pv.schedule.map(function (r) { return r.round + ' 回戦 ' + (r.players === null ? '—' : r.players + ' 人') + (r.joining ? '（うち途中から ' + r.joining + ' 人）' : ''); }).join('・') }));
        }
      }
      wrap.appendChild(bracket);
    }

    /** お知らせ（F09）・ルールの表示（F10）・公開する項目・タイムゾーン・自動終了（F05） */
    function eventSettingsPanel(ev) {
      var sec = openSection({
        eventId: ev.id,
        section: 'display',
        base: displayValues(ev),
        baseRev: ev.rev,
        saveLabel: '表示の設定を保存',
        labels: { announcement: 'お知らせ', category: '競技区分', startScore: '開始点数', inMode: 'イン', outMode: 'アウト', bull: 'ブル', roundLimit: 'ラウンド上限', ruleNote: '補足', pubAffiliation: '所属を閲覧ページに出す', pubRating: 'Rt を閲覧ページに出す', autoFinish: '自動で「終了」にする', timezone: 'タイムゾーン' },
      });
      var v = sec.values;
      var ann = el('textarea', { className: 'input', id: 'set-announcement', rows: 4, maxlength: 1000, value: v.announcement, placeholder: '例: 受付は 18:30 まで。駐車場はありません。' });
      var sel = function (id, options, value) {
        return el('select', { className: 'input input--auto', id: id }, options.map(function (o) {
          return el('option', { value: o[0], text: o[1], selected: String(value === null || value === undefined ? '' : value) === o[0] ? true : null });
        }));
      };
      var category = sel('set-category', [['', '指定しない'], ['soft', 'ソフトダーツ'], ['steel', 'スティールダーツ']], v.category);
      var start = sel('set-start', [['', '指定しない'], ['101', '101'], ['301', '301'], ['501', '501'], ['701', '701'], ['901', '901'], ['1101', '1101'], ['1501', '1501']], v.startScore);
      var inMode = sel('set-in', [['', '指定しない'], ['open', 'オープンイン（制限なし）'], ['double', 'ダブルイン'], ['master', 'マスターイン（ダブル・トリプル）']], v.inMode);
      var outMode = sel('set-out', [['', '指定しない'], ['open', 'オープンアウト（制限なし）'], ['double', 'ダブルアウト'], ['master', 'マスターアウト（ダブル・トリプル）']], v.outMode);
      var bull = sel('set-bull', [['', '指定しない'], ['fat', 'ファットブル（ブルを 50 点の 1 つにする。ソフト向け）'], ['separate', 'セパレートブル（25・50）']], v.bull);
      var roundLimit = el('input', { className: 'input input--short', id: 'set-round-limit', type: 'number', min: 1, max: 99, value: v.roundLimit });
      var ruleNote = el('input', { className: 'input', id: 'set-rule-note', maxlength: 200, value: v.ruleNote, placeholder: '補足（任意）' });
      var pubAff = el('input', { type: 'checkbox', id: 'set-pub-affiliation', checked: v.pubAffiliation });
      var pubRt = el('input', { type: 'checkbox', id: 'set-pub-rating', checked: v.pubRating });
      var autoFinish = el('input', { type: 'checkbox', id: 'set-auto-finish', checked: v.autoFinish });
      var tz = sel('set-tz', ['Asia/Tokyo', 'Asia/Seoul', 'Asia/Taipei', 'Asia/Shanghai', 'Asia/Singapore', 'Australia/Sydney', 'Europe/London', 'Europe/Berlin', 'America/New_York', 'America/Los_Angeles', 'UTC'].map(function (z) { return [z, z]; }), v.timezone);
      [
        field('閲覧ページのお知らせ（公開。運営メモとは別です。閲覧ページの通常の更新で反映され、通知は送りません）', ann),
        el('fieldset', { className: 'fieldset' }, [
          el('legend', { text: 'ルールの表示（閲覧ページに出す説明。n02 の採点には使いません）' }),
          el('div', { className: 'row row--tight' }, [field('競技区分', category), field('開始点数（01）', start)]),
          el('div', { className: 'row row--tight' }, [field('イン', inMode), field('アウト', outMode)]),
          el('div', { className: 'row row--tight' }, [field('ブル', bull), field('ラウンド上限（任意）', roundLimit)]),
          field('補足', ruleNote),
          el('p', { className: 'muted small', text: 'Leg 制・セット制・Best of は段階ごとのルール（「形式」タブ）から表示します。スティールダーツではファットブルは選べません。' }),
        ]),
        el('label', { className: 'check' }, [pubAff, ' 所属を閲覧ページに出す']),
        el('label', { className: 'check' }, [pubRt, ' Rt を閲覧ページに出す']),
        el('label', { className: 'check' }, [autoFinish, ' すべての段階が終わったら自動で「終了」にする（訂正で終わっていない段階ができたら「開催中」に戻します）']),
        field('予定の時刻のタイムゾーン（表示用）', tz),
      ].forEach(function (n) {
        sec.fieldset.appendChild(n);
      });
      sec.wire(
        function () {
          return { announcement: ann.value, category: category.value, startScore: start.value, inMode: inMode.value, outMode: outMode.value, bull: bull.value, roundLimit: roundLimit.value, ruleNote: ruleNote.value, pubAffiliation: pubAff.checked, pubRating: pubRt.checked, autoFinish: autoFinish.checked, timezone: tz.value };
        },
        function (x, dr) {
          var any = x.category || x.startScore || x.inMode || x.outMode || x.bull || x.roundLimit || String(x.ruleNote).trim();
          return {
            action: 'updateEventSettings',
            payload: {
              eventId: ev.id,
              rev: dr.baseRev,
              announcement: x.announcement,
              ruleDisplay: any ? { category: x.category, startScore: x.startScore ? Number(x.startScore) : null, inMode: x.inMode, outMode: x.outMode, bull: x.bull, roundLimit: x.roundLimit, note: x.ruleNote } : null,
              publicFields: { affiliation: x.pubAffiliation, rating: x.pubRating },
              autoFinish: x.autoFinish,
              timezone: x.timezone,
            },
            okMessage: '保存しました。',
          };
        }
      );
      return el('section', { className: 'panel', id: 'settings-display' }, [
        el('h3', { text: 'お知らせ・ルールの表示・公開する項目' }),
        el('form', { className: 'form', onSubmit: sec.submit }, [sec.fieldset, sec.footer()]),
      ]);
    }

    /** 共同主催者（F20）: Google アカウント単位。追加・解除は大会を作った本人と管理者だけ。招待メールは送らない */
    function collaboratorsPanel(d) {
      var ev = d.event;
      var email = el('input', { className: 'input', id: 'collab-email', type: 'email', placeholder: '共同主催者の Google アカウント（メールアドレス）' });
      var list = d.collaborators || [];
      return el('section', { className: 'panel' }, [
        el('h3', { text: '共同主催者' }),
        el('p', { className: 'muted small', text: 'Google アカウントで、この大会を一緒に運営できる人を追加します（招待メールは送りません。相手には運営画面の URL を伝えてください）。共同主催者は結果の入力・組み合わせ・設定の変更ができますが、大会の削除・管理パスワード・共同主催者の管理はできません。解除すると、その人のログイン中の画面でもすぐに操作できなくなります。' }),
        el('p', { className: 'muted small', text: '追加した時点では「招待中」で、相手がその Google アカウントでログインすると有効になります。Gmail・Google Workspace 以外のアドレスは Google が今の持ち主を保証しないため、相手のログインの後に「承認」が必要です（相手に、ログインした日時を確かめてから承認してください）。' }),
        list.length
          ? el('ul', { className: 'plain-list' }, list.map(function (c) {
              var status = c.status === 'active' ? '' : c.status === 'pending' ? ' — 承認待ち' : ' — 招待中（相手のログイン待ち）';
              var claims = (c.claims || []).map(function (cl) {
                return el('li', null, [
                  el('span', { text: formatDateTime(cl.at) + ' にログイン（アカウントの識別: ' + cl.ref + '）' }),
                  ' ',
                  confirmButton('承認', 'この人を承認', function () { mutate('approveCollaborator', { eventId: ev.id, collabId: c.id, rev: c.rev, ref: cl.ref }, '共同主催者を承認しました。'); }),
                ]);
              });
              return el('li', null, [
                el('span', { text: c.email + '（' + formatDateTime(c.addedAt) + ' 追加）' + status }),
                ' ',
                confirmButton('解除', '本当に解除', function () { mutate('removeCollaborator', { eventId: ev.id, collabId: c.id }, '解除しました。'); }),
                claims.length ? el('ul', { className: 'plain-list' }, claims) : null,
              ]);
            }))
          : el('p', { className: 'muted small', text: '共同主催者はいません。' }),
        el('form', {
          className: 'row',
          onSubmit: function (e) {
            e.preventDefault();
            mutate('addCollaborator', { eventId: ev.id, email: email.value }, '共同主催者を追加しました。');
          },
        }, [el('label', { className: 'visually-hidden', for: 'collab-email', text: '共同主催者の Google アカウント' }), email, el('button', { className: 'btn', type: 'submit', 'data-mut': true, text: '追加' })]),
      ]);
    }

    /** 大会設定の複製（F12）: 形式・ルール・組の設定・順位の決め方などを、新しい大会（準備中・非公開）に写す */
    function duplicatePanel(ev) {
      var name = el('input', { className: 'input', id: 'dup-name', maxlength: 80, value: ev.name + '（コピー）' });
      var players = el('input', { type: 'checkbox', id: 'dup-players' });
      return el('section', { className: 'panel' }, [
        el('h3', { text: 'この大会の設定を複製' }),
        el('p', { className: 'muted small', text: '段階・ルール・グループ・順位の決め方・お知らせ以外の表示設定を、新しい大会（準備中・非公開）に写します。結果・組み合わせ・変更履歴・管理パスワード・共同主催者は写しません。新しい大会の主催者は、複製した人です。' }),
        field('新しい大会の名前', name),
        el('label', { className: 'check' }, [players, ' 選手（名前・所属・Rt・シード）も写す']),
        el('div', { className: 'btn-row' }, [el('button', { className: 'btn', type: 'button', 'data-mut': true, text: '複製して新しい大会を作る', onClick: function () { mutate('duplicateEvent', { eventId: ev.id, name: name.value, includePlayers: players.checked }, '複製しました。新しい大会を開きます。'); } })]),
      ]);
    }

    function renderSettings() {
      var d = state.detail;
      var ev = d.event;
      var isAdmin = !!(state.boot && state.boot.role.isPlatformAdmin);
      var sec = openSection({
        eventId: ev.id,
        section: 'event',
        base: eventInfoValues(ev),
        baseRev: ev.rev,
        saveLabel: '大会情報を保存',
        labels: { name: '大会名', dateLabel: '開催日', status: '状態', isPublic: '閲覧画面に公開する', isFeatured: '既定表示', notes: '運営メモ' },
        format: function (k, x) {
          return k === 'status' ? EVENT_STATUS_LABEL[x] || String(x) : displayDraftValue(x);
        },
      });
      var v = sec.values;
      var name = el('input', { className: 'input', id: 'set-name', value: v.name, maxlength: 80, required: true });
      var date = el('input', { className: 'input', id: 'set-date', value: v.dateLabel, maxlength: 40 });
      var status = el('select', { className: 'input', id: 'set-status' }, Object.keys(EVENT_STATUS_LABEL).map(function (k) {
        return el('option', { value: k, text: EVENT_STATUS_LABEL[k], selected: k === v.status ? true : null });
      }));
      var isPublic = el('input', { type: 'checkbox', id: 'set-public', checked: v.isPublic });
      var featured = el('input', { type: 'checkbox', id: 'set-featured', checked: v.isFeatured });
      var notes = el('input', { className: 'input', id: 'set-notes', value: v.notes, maxlength: 200 });
      [
        field('大会名', name),
        field('開催日', date),
        field('状態', status),
        el('label', { className: 'check' }, [isPublic, ' 閲覧画面に公開する']),
        isAdmin ? el('label', { className: 'check' }, [featured, ' 閲覧画面の既定表示にする（URL に大会指定がないときに表示。管理者のみ）']) : null,
        field('運営メモ（非公開）', notes),
      ].forEach(function (n) {
        if (n) sec.fieldset.appendChild(n);
      });
      sec.wire(
        function () {
          return { name: name.value, dateLabel: date.value, status: status.value, isPublic: isPublic.checked, isFeatured: featured.checked, notes: notes.value };
        },
        function (x, dr) {
          return { action: 'updateEvent', payload: { eventId: ev.id, rev: dr.baseRev, name: x.name, dateLabel: x.dateLabel, status: x.status, isPublic: x.isPublic, isFeatured: x.isFeatured, notes: x.notes }, okMessage: '保存しました。' };
        }
      );
      var eventForm = el('section', { className: 'panel', id: 'settings-event' }, [
        el('h3', { text: '大会情報' }),
        el('form', { className: 'form', onSubmit: sec.submit }, [sec.fieldset, sec.footer()]),
      ]);

      var url = eventUrl(win.location, ev.id);
      var urlBox = el('code', { className: 'issued__url', id: 'event-url', text: url });
      var copy = el('button', { className: 'btn', type: 'button', text: 'URL をコピー' });
      copy.addEventListener('click', function () {
        try {
          win.navigator.clipboard.writeText(url).then(
            function () {
              copy.textContent = 'コピーしました';
            },
            function () {
              selectText(urlBox);
            }
          );
        } catch (e) {
          selectText(urlBox);
        }
      });
      var accessPanel = el('section', { className: 'panel' }, [
        el('h3', { text: '店舗スタッフに運営を任せる' }),
        el('p', { className: 'muted small', text: 'スタッフには、この URL と管理パスワードを別々に伝えてください（URL だけでは開けません）。スタッフは結果の入力などの運営ができますが、管理パスワードの変更はできません。' }),
        urlBox,
        el('div', { className: 'btn-row' }, [copy]),
      ]);
      if (ev.canChangePassword) {
        var pass = el('input', { className: 'input', id: 'staff-pass-new', type: 'password', autocomplete: 'new-password', maxlength: 64 });
        accessPanel.appendChild(el('p', { text: '管理パスワード: ' + (ev.staffPasswordSet ? '設定済み（' + formatDateTime(ev.staffPasswordSetAt) + '）' : '未設定（スタッフは開けません）') }));
        accessPanel.appendChild(
          el('form', {
            className: 'form',
            onSubmit: function (e) {
              e.preventDefault();
              mutate('setStaffPassword', { eventId: ev.id, rev: ev.rev, password: pass.value }, '管理パスワードを設定しました。以前のパスワードで開いているスタッフの画面は、もう一度ログインが必要です。');
            },
          }, [
            field(ev.staffPasswordSet ? '新しい管理パスワード（8〜64 文字・空白なし）' : '管理パスワード（8〜64 文字・空白なし）', pass),
            el('button', { className: 'btn btn--primary', type: 'submit', 'data-mut': true, text: ev.staffPasswordSet ? '変更する' : '設定する' }),
          ])
        );
        if (ev.staffPasswordSet) {
          accessPanel.appendChild(
            el('div', { className: 'btn-row' }, [
              confirmButton('管理パスワードを解除', '本当に解除（スタッフは開けなくなります）', function () {
                mutate('setStaffPassword', { eventId: ev.id, rev: ev.rev, password: '' }, '管理パスワードを解除しました。');
              }),
            ])
          );
        }
      } else {
        accessPanel.appendChild(el('p', { className: 'muted small', text: '管理パスワードの変更は、大会を作った主催者だけが行えます。' }));
      }
      // 設定を 基本情報／公開・表示／権限／その他 に分ける。保存は今までどおり欄ごと
      var access = [accessPanel];
      if (ev.canManageCollaborators) access.push(collaboratorsPanel(d));
      if (isAdmin) {
        var owner = el('input', { className: 'input', id: 'owner-email', type: 'email', value: ev.ownerEmail || '', placeholder: '主催者の Google アカウントのメールアドレス' });
        access.push(
          el('section', { className: 'panel' }, [
            el('h3', { text: '主催者（管理者のみ）' }),
            el('p', { className: 'muted small', text: 'この大会を運営できる Google アカウント。v0.4 以前に作った大会や、管理者が作った大会に主催者を付けるときに使います。空欄にすると管理者だけが運営できます。' }),
            ownerLinkInfo(ev),
            el('form', {
              className: 'row',
              onSubmit: function (e) {
                e.preventDefault();
                mutate('setOwner', { eventId: ev.id, rev: ev.rev, ownerEmail: owner.value }, '主催者を保存しました。');
              },
            }, [el('label', { className: 'visually-hidden', for: 'owner-email', text: '主催者の Google アカウント' }), owner, el('button', { className: 'btn', type: 'submit', 'data-mut': true, text: '保存' })]),
          ])
        );
      }
      var other = [];
      if (ev.role !== 'staff') other.push(duplicatePanel(ev));
      if (ev.canChangePassword) other.push(renderDeletePanel(ev));
      var hasDraft = function (section) {
        return !!draftMem[draftKey(ev.id, section, '')];
      };
      var groups = [
        { id: 'basic', label: '基本情報', panels: [eventForm, settingsSummary(d)], dirty: hasDraft('event'), layout: 'settings-grid' },
        { id: 'display', label: '公開・表示', panels: [eventSettingsPanel(ev)], dirty: hasDraft('display') },
        { id: 'access', label: '権限', panels: access },
        { id: 'other', label: 'その他', panels: other },
      ].filter(function (g) {
        return g.panels.length;
      });
      var cur = groups.filter(function (g) { return g.id === state.ui.settingsTab; })[0] || groups[0];
      var sub = el('div', { className: 'chips subtabs', role: 'group', 'aria-label': '大会設定の分類' }, groups.map(function (g) {
        return el('button', {
          type: 'button',
          className: 'chip',
          id: 'settings-tab-' + g.id,
          'aria-pressed': String(g.id === cur.id),
          text: g.label + (g.dirty ? '（未保存）' : ''),
          onClick: function () {
            state.ui.settingsTab = g.id;
            render();
          },
        });
      }));
      return el('div', { className: 'stack' }, [el('div', { className: 'panel panel--tight' }, [el('h3', { className: 'visually-hidden', text: '大会設定' }), sub]), el('div', { className: 'stack ' + (cur.layout || '') }, cur.panels)]);
    }

    /** 基本情報の横に出すまとめ（公開の状態・保存していない欄）。読み込んだ大会の内容と下書きの有無だけで作る */
    function settingsSummary(d) {
      var ev = d.event;
      var rows = [
        ['状態', EVENT_STATUS_LABEL[ev.status] || ev.status],
        ['公開', d.publication.published ? '公開中（' + formatDateTime(d.publication.publishedAt) + ' 更新）' : '非公開'],
        ['選手', d.players.length + ' 名'],
        ['試合', '確定 ' + d.progress.final + ' / ' + d.progress.total],
      ];
      // 入力のたびに書き換える（描き直さない）
      var pendingLine = el('p', { id: 'settings-pending' });
      sectionPainters.push(function () {
        var pending = [];
        if (draftMem[draftKey(ev.id, 'event', '')]) pending.push('大会情報');
        if (draftMem[draftKey(ev.id, 'display', '')]) pending.push('公開・表示');
        d.stages.forEach(function (st) {
          if (draftMem[draftKey(ev.id, 'stage', st.id)]) pending.push('形式: ' + st.name);
        });
        pendingLine.className = pending.length ? 'save-state save-state--dirty' : 'muted small';
        pendingLine.textContent = pending.length ? '保存していない欄: ' + pending.join('、') : '保存していない変更はありません。';
      });
      sectionPainters[sectionPainters.length - 1]();
      var dl = el('dl', { className: 'summary' });
      rows.forEach(function (r) {
        dl.appendChild(el('dt', { text: r[0] }));
        dl.appendChild(el('dd', { text: r[1] }));
      });
      return el('aside', { className: 'panel settings-summary' }, [
        el('h3', { text: '今の状態' }),
        dl,
        pendingLine,
        el('p', { className: 'muted small', text: '設定は欄ごとに保存します。保存していない入力は、画面を移っても残ります。' }),
      ]);
    }

    /**
     * 主催者の Google アカウントの紐付け（管理者のみ）。メールアドレスを設定しただけでは権限はなく、本人のログインで紐付く。
     * Google が持ち主を保証しないアドレスは、確認待ちのログインを管理者が承認する（本人に、ログインした日時を確かめてから）
     */
    function ownerLinkInfo(ev) {
      var link = ev.ownerLink;
      if (!link || !ev.ownerEmail) return null;
      if (link.linked) return el('p', { className: 'muted small', text: '紐付け済み（' + (link.via === 'approved' ? '管理者が承認' : link.via === 'created' ? '作成した本人' : '本人のログイン') + '・' + formatDateTime(link.at) + '）' });
      var claims = link.claims || [];
      return el('div', null, [
        el('p', { className: 'notice', text: claims.length ? '確認待ちのログインがあります。本人に確かめてから承認してください（同じアドレスのアカウントが複数あるときは、なりすまし・アドレスの再割り当ての可能性があります）。' : 'まだ紐付いていません。この Google アカウントでログインすると紐付きます（Gmail・Google Workspace 以外のアドレスは、ログインの後にここで承認が必要です）。' }),
        claims.length
          ? el('ul', { className: 'plain-list' }, claims.map(function (cl) {
              return el('li', null, [
                el('span', { text: cl.email + ' — ' + formatDateTime(cl.at) + ' にログイン（アカウントの識別: ' + cl.ref + '）' }),
                ' ',
                confirmButton('承認', 'この人を主催者にする', function () { mutate('approveOwnerClaim', { eventId: ev.id, rev: ev.rev, ref: cl.ref }, '主催者を承認しました。'); }),
              ]);
            }))
          : null,
      ]);
    }

    /** ファイルとして保存させる（ダウンロード） */
    function saveFile(blob, name) {
      var a = el('a', { href: URL.createObjectURL(blob), download: name });
      doc.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () {
        URL.revokeObjectURL(a.href);
      }, 10000);
    }

    /**
     * 大会の削除（アーカイブ）。大会を作った本人と管理者だけ。
     * ①大会の全データをファイルに保存 → ②大会名を入力 → ③削除。保存しない場合は、そのことを明示的に選ぶ
     */
    function renderDeletePanel(ev) {
      var exported = false;
      var confirmName = el('input', { className: 'input', id: 'delete-confirm', autocomplete: 'off', placeholder: ev.name });
      var skipSave = el('input', { type: 'checkbox', id: 'delete-skip-save' });
      var deleteButton = el('button', { className: 'btn btn--danger', type: 'button', 'data-mut': true, 'data-locked': '1', disabled: true, text: 'この大会を削除する' });
      var saveButton = el('button', { className: 'btn', type: 'button', text: '① 大会のデータを保存（JSON ファイル）' });
      var sync = function () {
        var ready = confirmName.value.replace(/\s+/g, ' ').trim() === ev.name && (exported || skipSave.checked);
        deleteButton.setAttribute('data-locked', ready ? '0' : '1');
        deleteButton.disabled = state.busy || !ready;
      };
      confirmName.addEventListener('input', sync);
      skipSave.addEventListener('change', sync);
      var exportedToken = '';
      var exportedEpoch = -1;
      saveButton.addEventListener('click', function () {
        // 保存待ちの試合結果があるうちに保存したファイルには、その結果が入らない
        if (queuePending(ev.id)) return;
        saveButton.disabled = true;
        var token = state.detail && state.detail.event.id === ev.id ? state.detail.viewToken || '' : '';
        var epoch = advPreviewEpoch;
        api
          .query('exportEvent', { eventId: ev.id })
          .then(function (data) {
            exportedToken = token;
            exportedEpoch = epoch;
            var day = String(data.exportedAt || '').slice(0, 10).replace(/-/g, '');
            saveFile(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }), 'n02-tournament-' + ev.id + '-' + day + '.json');
            exported = true;
            saveButton.textContent = '保存しました（もう一度保存する）';
            toast('ok', '大会のデータをファイルに保存しました。保存先のフォルダを確認してください。');
            sync();
          })
          .catch(handleError)
          .then(function () {
            saveButton.disabled = false;
          });
      });
      deleteButton.addEventListener('click', function () {
        if (queuePending(ev.id)) return;
        // ファイルに保存した後に試合結果が変わった（この画面で分かる範囲）: 保存し直してもらう
        // 別のタブの保存は、この画面の内容（viewToken）を読み直す前でも advPreviewEpoch で分かる
        if (exported && !skipSave.checked && ((state.detail && state.detail.event.id === ev.id && exportedToken !== (state.detail.viewToken || '')) || exportedEpoch !== advPreviewEpoch)) {
          exported = false;
          saveButton.textContent = '① 大会のデータを保存（JSON ファイル）';
          sync();
          toast('error', 'データをファイルに保存した後に試合結果が変わりました。もう一度保存してから削除してください。');
          return;
        }
        mutate('deleteEvent', { eventId: ev.id, rev: ev.rev, confirmName: confirmName.value }, '大会「' + ev.name + '」を削除しました。').then(function (data) {
          if (data && data.deletedEventId) {
            forgetEventSummary(data.deletedEventId);
            goHome();
          }
        });
      });
      return el('section', { className: 'panel danger-zone' }, [
        el('h3', { text: '大会の削除' }),
        el('p', { className: 'muted small', text: 'この大会のデータ（選手・組み合わせ・試合結果・変更履歴・閲覧ページ）をスプレッドシートから消します。元に戻せません。消す前に、データをファイルに保存しておくことをおすすめします（保存したファイルからは、主催者のページの「その他の作成」→「ファイルから復元」で新しい大会として作り直せます）。' }),
        el('div', { className: 'btn-row' }, [saveButton]),
        el('label', { className: 'check' }, [skipSave, ' 保存せずに削除する']),
        field('② 確認のため、大会名「' + ev.name + '」を入力', confirmName),
        el('div', { className: 'btn-row' }, [deleteButton]),
      ]);
    }

    /* ---------- 出力・印刷（F02・F03） ---------- */

    function scoreText(m) {
      if (m.status !== 'final' && m.status !== 'live') return '';
      if (m.resultType === 'walkover') return '不戦勝';
      var a = m.p1.sets !== null && m.p1.sets !== undefined ? m.p1.sets : m.p1.legs;
      var b = m.p2.sets !== null && m.p2.sets !== undefined ? m.p2.sets : m.p2.legs;
      return a === null || a === undefined ? '' : a + '-' + b;
    }

    function winnerName(m) {
      if (m.status !== 'final') return '';
      if (m.draw) return '引き分け';
      return m.winnerId === m.p1.id ? m.p1.name : m.winnerId === m.p2.id ? m.p2.name : '';
    }

    /** CSV（F02）。日本語名・カンマ・引用符・改行に対応し、数式として実行されないようにする。メール・メモ・理由は入れない */
    function csvFor(kind) {
      var d = state.detail;
      var rows;
      if (kind === 'players') {
        rows = [['名前', '所属', 'Rt', 'シード', '棄権・失格']].concat(d.players.map(function (p) {
          return [p.name, p.affiliation || '', p.rating || '', p.seed || '', p.withdrawn ? (p.withdrawn.kind === 'disqualified' ? '失格' : '棄権') : ''];
        }));
      } else if (kind === 'standings') {
        rows = [['段階', '組', '順位', '同順位', '選手', '勝ち点', '勝', '分', '敗', '得 Leg', '失 Leg', 'Buchholz']];
        var nameOf = {};
        d.players.forEach(function (p) {
          nameOf[p.id] = p.name;
        });
        d.stages.forEach(function (st) {
          var groups = st.type === 'series' ? [{ name: '累計', standings: st.standings }] : st.groups || [];
          groups.forEach(function (g) {
            g.standings.forEach(function (r) {
              rows.push([st.name, g.name, r.rank, r.tied ? '同' : '', nameOf[r.playerId] || '', r.points === undefined ? '' : r.points, r.won === undefined ? '' : r.won, r.drawn || 0, r.lost === undefined ? '' : r.lost, r.legsFor, r.legsAgainst, r.buchholz === undefined ? '' : r.buchholz]);
            });
          });
          if (st.champion) rows.push([st.name, '', 1, '', st.champion.name, '', '', '', '', '', '', '']);
        });
      } else {
        rows = [['段階', '組・節・回戦', '試合', '選手 1', '選手 2', '結果', '状態', '勝者', '特殊な結果', '日付', '時刻', '会場', 'ボード', '審判', '予定の状態']];
        allEventMatches(d).forEach(function (x) {
          var m = x.m;
          var sch = m.schedule || {};
          rows.push([x.st.name, x.sec.name, m.label || 'R' + m.round, m.p1.name || '', m.p2.name || '', scoreText(m), MATCH_STATUS_LABEL[m.status] || m.status, winnerName(m), m.resultType ? RESULT_TYPE_LABEL[m.resultType] : '', sch.date || '', sch.time || '', sch.venue || '', sch.board || '', sch.referee || '', sch.status ? SCHEDULE_STATUS_LABEL[sch.status] : '']);
        });
      }
      return global.TPAdminIO.toCsv(rows);
    }

    function printTable(title, heads, rows) {
      return el('table', { className: 'print-table' }, [
        el('thead', null, [el('tr', null, [el('th', { colspan: String(heads.length), className: 'print-table__title', text: title })]), el('tr', null, heads.map(function (h) { return el('th', { scope: 'col', text: h }); }))]),
        el('tbody', null, rows.map(function (r) {
          return el('tr', null, r.map(function (c) { return el('td', { text: c === null || c === undefined ? '' : String(c) }); }));
        })),
      ]);
    }

    /** 印刷用の内容（F03）。大きな表は縮小せず、行の途中で切らずにページを分け、見出しの行を各ページに出す */
    function buildPrint(kind) {
      var d = state.detail;
      var nameOf = {};
      d.players.forEach(function (p) {
        nameOf[p.id] = p.name;
      });
      var root = el('div', { className: 'print-doc' }, [
        el('header', { className: 'print-head' }, [el('h1', { text: d.event.name }), el('p', { text: [d.event.dateLabel, { bracket: '対戦表', standings: '順位', schedule: '予定一覧' }[kind], '出力 ' + formatDateTime(new Date().toISOString())].filter(Boolean).join('・') })]),
      ]);
      if (kind === 'schedule') {
        var rows = allEventMatches(d)
          .filter(function (x) {
            return x.m.status !== 'void';
          })
          .sort(function (a, b) {
            var da = a.m.schedule && a.m.schedule.date ? a.m.schedule.date + ' ' + (a.m.schedule.time || '99:99') : '9999';
            var db = b.m.schedule && b.m.schedule.date ? b.m.schedule.date + ' ' + (b.m.schedule.time || '99:99') : '9999';
            return da < db ? -1 : da > db ? 1 : a.si - b.si || (a.m.round || 0) - (b.m.round || 0);
          })
          .map(function (x) {
            var sch = x.m.schedule || {};
            return [sch.date ? sch.date.replace(/-/g, '/') + (sch.time ? ' ' + sch.time : '') : sch.status === 'postponed' ? '日程未定' : '未定', x.st.name + '・' + x.sec.name, x.m.label || 'R' + x.m.round, (x.m.p1.name || '未定') + ' vs ' + (x.m.p2.name || (x.m.status === 'bye' ? '（不戦）' : '未定')), sch.board || '', sch.referee || '', PHASE_LABEL[matchPhase(x.m)] + (sch.status ? '・' + SCHEDULE_STATUS_LABEL[sch.status] : '')];
          });
        root.appendChild(printTable('予定一覧', ['日時', '段階・組', '試合', '対戦', 'ボード', '審判', '状態'], rows));
        return root;
      }
      d.stages.forEach(function (st) {
        root.appendChild(el('h2', { className: 'print-stage', text: st.name + '（' + (STAGE_TYPE_LABEL[st.type] || st.type) + '）' + (st.champion ? '　優勝: ' + st.champion.name : '') }));
        if (kind === 'standings') {
          var groups = st.type === 'series' ? [{ name: '累計順位', standings: st.standings }] : st.groups || [];
          if (!groups.length) root.appendChild(el('p', { text: st.champion ? '優勝: ' + st.champion.name + (st.runnerUp ? '・準優勝: ' + st.runnerUp.name : '') : '順位表のない段階です。' }));
          groups.forEach(function (g) {
            var pts = g.standings.some(function (r) {
              return r.points !== undefined;
            });
            root.appendChild(printTable(st.name + '・' + g.name, ['順位', '選手'].concat(pts ? ['勝ち点'] : []).concat(['勝-分-敗', 'Leg 得-失']), g.standings.map(function (r) {
              return [(r.tied ? '=' : '') + r.rank, nameOf[r.playerId] || ''].concat(pts ? [r.points] : []).concat([(r.won || 0) + '-' + (r.drawn || 0) + '-' + (r.lost || 0), r.legsFor + '-' + r.legsAgainst]);
            })));
          });
          return;
        }
        stageSections(st).forEach(function (sec) {
          root.appendChild(printTable(st.name + '・' + sec.name, ['試合', '選手 1', '結果', '選手 2', '勝者', '状態'], sec.matches.map(function (m) {
            return [m.label || 'R' + m.round, m.p1.name || '未定', scoreText(m), m.p2.name || (m.status === 'bye' ? '（不戦）' : '未定'), winnerName(m), (MATCH_STATUS_LABEL[m.status] || m.status) + (m.resultType && m.resultType !== 'bye' ? '・' + RESULT_TYPE_LABEL[m.resultType] : '')];
          })));
        });
        if (!stageSections(st).length) root.appendChild(el('p', { text: '組み合わせはまだありません。' }));
      });
      return root;
    }

    function printNow(kind, orientation) {
      var box = doc.getElementById('print-root');
      if (!box) {
        box = el('div', { id: 'print-root', className: 'print-root' });
        doc.body.appendChild(box);
      }
      box.textContent = '';
      box.appendChild(buildPrint(kind));
      var land = doc.getElementById('print-landscape');
      if (land) land.disabled = orientation !== 'landscape';
      doc.body.classList.add('is-printing');
      var done = function () {
        doc.body.classList.remove('is-printing');
        win.removeEventListener('afterprint', done);
      };
      win.addEventListener('afterprint', done);
      if (typeof win.print === 'function') win.print();
    }

    function renderOutput() {
      var d = state.detail;
      var ev = d.event;
      var day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      var csvButton = function (kind, label) {
        return el('button', { className: 'btn', type: 'button', text: label, onClick: function () { saveFile(new Blob([csvFor(kind)], { type: 'text/csv;charset=utf-8' }), 'n02-' + kind + '-' + ev.id + '-' + day + '.csv'); toast('ok', 'CSV を保存しました。'); } });
      };
      var orient = el('select', { className: 'input input--auto', id: 'print-orientation', 'aria-label': '用紙の向き' }, [el('option', { value: 'portrait', text: 'A4 縦' }), el('option', { value: 'landscape', text: 'A4 横' })]);
      var printButton = function (kind, label) {
        return el('button', { className: 'btn', type: 'button', text: label, onClick: function () { printNow(kind, orient.value); } });
      };
      var exportButton = el('button', { className: 'btn', type: 'button', text: '大会のデータを保存（JSON ファイル）' });
      exportButton.addEventListener('click', function () {
        exportButton.disabled = true;
        api
          .query('exportEvent', { eventId: ev.id })
          .then(function (data) {
            saveFile(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }), 'n02-tournament-' + ev.id + '-' + day + '.json');
            toast('ok', '大会のデータをファイルに保存しました。');
          })
          .catch(handleError)
          .then(function () {
            exportButton.disabled = false;
          });
      });
      return el('div', { className: 'stack' }, [
        el('section', { className: 'panel' }, [
          el('h3', { text: 'CSV で保存' }),
          el('p', { className: 'muted small', text: 'Excel で開けます（UTF-8・BOM 付き）。選手一覧の CSV は「選手」タブの「CSV から登録」でそのまま読み込めます。メールアドレス・運営メモ・棄権や延期の理由は含めません。' }),
          el('div', { className: 'btn-row' }, [csvButton('players', '選手一覧'), csvButton('standings', '順位'), csvButton('matches', '対戦・結果・予定')]),
        ]),
        el('section', { className: 'panel' }, [
          el('h3', { text: '印刷' }),
          el('p', { className: 'muted small', text: 'ボタンやメニューは印刷しません。大きな表は縮小せずにページを分け、各ページに表の見出しを出します。印刷の画面で「PDF に保存」を選ぶと PDF にできます。' }),
          field('用紙', orient),
          el('div', { className: 'btn-row' }, [printButton('bracket', '対戦表を印刷'), printButton('standings', '順位を印刷'), printButton('schedule', '予定一覧を印刷')]),
        ]),
        ev.role !== 'staff'
          ? el('section', { className: 'panel' }, [
              el('h3', { text: 'データの保存' }),
              el('p', { className: 'muted small', text: '大会の全データを JSON ファイルに保存します（管理パスワード・共同主催者は含めません）。主催者のページの「その他の作成」→「ファイルから復元」で、新しい大会として作り直せます。' }),
              el('div', { className: 'btn-row' }, [exportButton]),
            ])
          : null,
      ]);
    }

    /* ---------- 期制リーグ（v1.0） ---------- */

    /** 「12, 30」のような入力を数の配列にする。空欄の項目は null（目標人数・定員の「指定なし」） */
    function parseNumberList(text, keepBlank) {
      var parts = String(text || '').split(/[,、\s]+/);
      if (!keepBlank) parts = parts.filter(Boolean);
      else {
        parts = String(text || '').split(/[,、]/).map(function (x) {
          return x.trim();
        });
        while (parts.length && !parts[parts.length - 1]) parts.pop();
      }
      return parts.map(function (x) {
        return x === '' ? null : Number(String(x).normalize('NFKC'));
      });
    }

    function listText(arr) {
      return (arr || [])
        .map(function (v) {
          return v === null || v === undefined ? '' : String(v);
        })
        .join(', ');
    }

    /** ディビジョン数の境目・目標人数・定員の入力欄（作成・移行・設定で共通） */
    function seasonRuleFields(prefix, cfg) {
      var c = cfg || {};
      var thresholds = el('input', { className: 'input', id: prefix + '-thresholds', value: listText(c.thresholds), placeholder: '例: 12, 30（12 人以上で 2 部制、30 人以上で 3 部制）', inputmode: 'numeric' });
      var targets = el('input', { className: 'input', id: prefix + '-targets', value: listText(c.targets), placeholder: '例: 10, 12（1 部 10 人・2 部 12 人。空欄 = 前期と同じ人数）' });
      var capacities = el('input', { className: 'input', id: prefix + '-capacities', value: listText(c.capacities), placeholder: '例: 12, 14, 16（空欄 = 定員なし）' });
      return {
        nodes: [
          field('ディビジョン数の境目（2 部制・3 部制…にする人数を、小さい順にカンマ区切り。空欄なら人数によらず 1 ディビジョン）', thresholds),
          field('各部の目標人数（1 部・2 部…の順。最下位の部は残りの人数。空欄の部は前期と同じ人数を保ち、ディビジョン数が変わるときは均等に分けます）', targets),
          field('各部の定員（1 部・2 部…の順。超える配置は確定できません）', capacities),
          el('p', { className: 'muted small', text: 'アプリは境目の人数を決めません。主催者が決めた境目と目標人数・定員だけで、次期のディビジョン数と人数を計算します。中間のディビジョンは 4 人以上、最上位・最下位は 2 人以上が必要です（昇格・降格・入替戦の対象が重ならないように）。上の部に欠員が出たら、下の部に残った選手の順位の順（入替戦に負けた 2 位 → 3 位 …）で繰り上げます。自動降格・自動昇格は欠員では取り消しません。' }),
        ],
        value: function () {
          return { thresholds: parseNumberList(thresholds.value), targets: parseNumberList(targets.value, true), capacities: parseNumberList(capacities.value, true) };
        },
      };
    }

    /** 主催者のホーム: 期制リーグ（1 期目）の作成 */
    function seasonCreatePanel() {
      var intro = el('p', { className: 'muted small', text: '期ごとに 1 つの大会を作ってたどる運営方式です。1 期目は全員が 1 つのリーグで総当たりを行い、その順位から 2 期目のディビジョンの配置案を作ります。2 期目以降は各期の終わりに、下位の部の 1 位が自動昇格・上位の部の最下位が自動降格し、上位の部の下から 2 位と下位の部の 2 位が入替戦を行います。次期の所属は、主催者がプレビューを確認・修正して確定するまで決まりません。入替戦は「プレーオフ」と呼ばれることもありますが、「リーグ → トーナメント」（リーグ上位による決勝トーナメント）とは別の機能です。' });
      var name = el('input', { className: 'input', id: 'season-name', required: true, maxlength: 60, placeholder: '例: 水曜リーグ' });
      var date = el('input', { className: 'input', id: 'season-date', maxlength: 40, placeholder: '例: 2026年11月〜' });
      var organizer = el('input', { className: 'input', id: 'season-organizer', maxlength: 40, placeholder: '（任意・非公開）' });
      var rule = ruleInputs('season', { format: 'legs', bestOf: 5, setBestOf: 5, provisional: true });
      var cycles = el('select', { className: 'input input--short', id: 'season-cycles' }, [el('option', { value: '1', text: '1 回' }), el('option', { value: '2', text: '2 回' })]);
      var pw = el('input', { className: 'input input--short', id: 'season-p-win', type: 'number', value: '2', min: -99, max: 99 });
      var pd = el('input', { className: 'input input--short', id: 'season-p-draw', type: 'number', value: '1', min: -99, max: 99 });
      var pl = el('input', { className: 'input input--short', id: 'season-p-loss', type: 'number', value: '0', min: -99, max: 99 });
      var rules = seasonRuleFields('season', {});
      return el('section', { className: 'panel', id: 'season-create' }, [
        el('h3', { text: '期制リーグ（昇降格・入替戦）' }),
        intro,
        el('form', {
          className: 'form',
          onSubmit: function (e) {
            e.preventDefault();
            var r = rules.value();
            mutate('createSeasonLeague', {
              name: name.value,
              dateLabel: date.value,
              organizerName: organizer.value,
              rule: rule.value(),
              cycles: Number(cycles.value),
              points: { win: Number(pw.value), draw: Number(pd.value), loss: Number(pl.value) },
              thresholds: r.thresholds,
              targets: r.targets,
              capacities: r.capacities,
            }, '期制リーグを作成しました（第1期の大会を開きます）。');
          },
        }, [
          field('期制リーグの名前（各期は「名前 第n期」として作ります）', name),
          field('第1期の開催時期（表示用）', date),
          field('主催者の名前（任意・管理者だけが見ます）', organizer),
          rule.node,
          field('各期のリーグで総当たりを行う回数', cycles),
          el('div', { className: 'field' }, [el('span', { className: 'field__label', text: '勝ち点（勝ち・引き分け・負け。アプリの既定値は 2・1・0）' }), el('div', { className: 'row row--tight' }, [el('span', { text: '勝ち' }), pw, el('span', { text: '引き分け' }), pd, el('span', { text: '負け' }), pl])]),
        ].concat(rules.nodes, [el('button', { className: 'btn btn--primary', type: 'submit', 'data-mut': true, text: '期制リーグを作成' })])),
      ]);
    }

    var MOVE_LABEL = {
      rank: '順位',
      stay: '残留',
      auto_promote: '自動昇格',
      auto_relegate: '自動降格',
      playoff_win_promote: '入替戦に勝って昇格',
      playoff_win_stay: '入替戦に勝って残留',
      playoff_lose_relegate: '入替戦に負けて降格',
      playoff_lose_stay: '入替戦に負けて残留',
      playoff_pending: '入替戦の結果待ち',
      new: '新規参加',
      return: '復帰',
      leave: '不参加（脱退）',
    };
    var PLAYOFF_STATE_LABEL = { none: '未作成', scheduled: '未開始', live: '進行中', final: '確定', check: '要確認' };

    function divisionLabel(k, count) {
      return count > 1 ? k + '部' : 'リーグ';
    }

    /** 次期の配置の修正の下書き（画面を描き直しても残す）。送る形は parseSeasonEdits_ と同じ */
    function seasonDraft(eventId) {
      var all = state.ui.seasonDraft || (state.ui.seasonDraft = {});
      return all[eventId] || (all[eventId] = { leave: {}, rejoin: {}, join: '', moves: {}, names: {} });
    }

    function seasonEditsOf(draft) {
      var join = String(draft.join || '')
        .split(/\r?\n/)
        .map(function (x) {
          return x.trim();
        })
        .filter(Boolean)
        .map(function (n) {
          return { name: n };
        });
      var moves = [];
      Object.keys(draft.moves).forEach(function (k) {
        var m = draft.moves[k];
        if (m && m.division) moves.push({ key: k, division: Number(m.division), reason: m.reason || '' });
      });
      var names = [];
      Object.keys(draft.names).forEach(function (k) {
        if (draft.names[k]) names.push({ key: k, name: draft.names[k] });
      });
      return {
        leave: Object.keys(draft.leave).filter(function (k) {
          return draft.leave[k];
        }),
        rejoin: Object.keys(draft.rejoin).filter(function (k) {
          return draft.rejoin[k];
        }),
        join: join,
        moves: moves,
        names: names,
      };
    }

    function loadSeasonPreview() {
      var d = state.detail;
      var draft = seasonDraft(d.event.id);
      state.ui.seasonPreviewLoading = true;
      render();
      return api
        .query('previewNextSeason', { eventId: d.event.id, edits: seasonEditsOf(draft) })
        .then(function (res) {
          state.ui.seasonPreview = { eventId: d.event.id, data: res };
        })
        .catch(handleError)
        .then(function () {
          state.ui.seasonPreviewLoading = false;
          render();
        });
    }

    function renderSeason() {
      var d = state.detail;
      var s = d.season;
      var wrap = el('div', { className: 'stack' });
      var owner = s.canEdit;
      if (!s.linked) {
        wrap.appendChild(renderSeasonConvert(d, s));
        return wrap;
      }
      // 期の一覧
      wrap.appendChild(
        el('section', { className: 'panel' }, [
          el('h3', { text: '期制リーグ「' + s.league.name + '」 第' + s.seasonNo + '期' }),
          el('ol', { className: 'plain-list season-list' }, s.seasons.map(function (x) {
            return el('li', null, [
              x.current ? el('strong', { text: '第' + x.no + '期（この大会）' }) : x.canOpen ? el('a', { href: '#e=' + encodeURIComponent(x.eventId), text: '第' + x.no + '期: ' + x.name }) : el('span', { text: '第' + x.no + '期: ' + x.name + (x.exists ? '（運営の権限なし）' : '') }),
              ' ',
              x.exists ? el('span', { className: 'badge ' + (x.isPublic ? 'badge--on' : ''), text: x.isPublic ? '公開中' : '非公開' }) : null,
            ]);
          })),
          el('p', { className: 'muted small', text: '各期は独立した大会です（結果・順位・閲覧ページの URL を期ごとに持ちます）。選手は期をまたぐ会員 ID で対応付け、名前では対応付けません。次期の大会の主催者は今期の主催者で、共同主催者・管理パスワードは引き継ぎません（必要なら次期の「大会設定」で改めて追加してください）。' }),
        ])
      );
      if (s.error) wrap.appendChild(el('p', { className: 'panel error', text: s.error }));
      // 前期の訂正との照合（この期が前期から作った期のとき）
      if (s.drift && s.drift.changed) wrap.appendChild(renderSeasonDrift(d, s, s.drift, true));
      if (s.next && s.next.drift && s.next.drift.changed && !s.next.drift.acknowledged) {
        wrap.appendChild(el('section', { className: 'panel notice', role: 'alert' }, [
          el('p', { text: '第' + s.next.no + '期を作った後に、この期の結果（順位・入替戦）が変わりました。第' + s.next.no + '期の所属は自動では変えていません。第' + s.next.no + '期の「期・昇降格」タブで、反映するか記録として承認してください。' }),
          el('a', { href: '#e=' + encodeURIComponent(s.next.eventId), text: '第' + s.next.no + '期を開く' }),
        ]));
      }
      if (s.playoffs && s.divisions && s.divisions.length > 1) wrap.appendChild(renderSeasonPlayoffs(d, s));
      wrap.appendChild(renderSeasonNext(d, s));
      if (s.plan) wrap.appendChild(renderSeasonPlan(s));
      if (owner) wrap.appendChild(renderSeasonSettings(d, s));
      wrap.appendChild(renderSeasonMembers(d, s));
      return wrap;
    }

    /** 次期の作成が途中で止まった跡の説明（preview: プレビューの結果の中に出すとき） */
    function renderSeasonRepair(x, preview) {
      var parts = [];
      if (x.rows) parts.push('途中まで書かれた次期の行 ' + x.rows + ' 件を消します');
      if (x.removedMembers.length) parts.push('途中で作られた会員（' + x.removedMembers.join('、') + '）を消します');
      if (x.restoredMembers.length) parts.push('会員（' + x.restoredMembers.join('、') + '）の記録（参加・脱退・表示名など）を作成前の状態に戻します');
      if (x.keptMembers.length) parts.push('会員（' + x.keptMembers.join('、') + '）は他の大会の選手に付いているため残します');
      var box = el('div', { className: 'notice', role: 'status' }, [
        el('p', { text: '第' + x.seasonNo + '期の作成が、前回は途中で止まりました（大会はまだできていません）。' + (preview ? '確定すると、次のように片づけてから作り直します（大会 ID は前回と同じです）。' : '「次期の配置をプレビュー」で内容を確かめてから確定すると、片づけてから作り直します。') }),
      ]);
      if (parts.length) box.appendChild(el('ul', { className: 'plain-list' }, parts.map(function (t) { return el('li', { className: 'small', text: t }); })));
      if (x.legacy) box.appendChild(el('p', { className: 'muted small', text: '前の版のアプリで止まった跡のため、表示名の変更は戻せません。確定の後、会員の表示名を確かめてください。' }));
      return box;
    }

    function renderSeasonConvert(d, s) {
      var panel = el('section', { className: 'panel' }, [
        el('h3', { text: '期制リーグにする' }),
        el('p', { className: 'muted', text: 'このリーグの大会を、期制リーグの期にできます（移行）。選手ごとに新しい会員 ID を付け、他の大会の選手とは名前で結び付けません。ディビジョンが 2 つ以上なら入替戦の段階を足します。試合・結果は変えません。' }),
      ]);
      if (!s.canEdit) {
        panel.appendChild(el('p', { className: 'muted small', text: '移行は大会の主催者（Google ログイン）か管理者だけが行えます。' }));
        return panel;
      }
      var name = el('input', { className: 'input', id: 'convert-name', maxlength: 60, value: d.event.name });
      var no = el('input', { className: 'input input--short', id: 'convert-no', type: 'number', min: 1, max: 99, value: '1' });
      var rules = seasonRuleFields('convert', {});
      panel.appendChild(el('div', { className: 'form' }, [field('期制リーグの名前', name), field('この大会を第何期にするか', no)].concat(rules.nodes, [
        el('div', { className: 'btn-row' }, [
          el('button', { className: 'btn btn--primary', type: 'button', 'data-mut': true, text: '期制リーグにする', onClick: function () {
            var r = rules.value();
            mutate('convertToSeasonLeague', { eventId: d.event.id, name: name.value, seasonNo: Number(no.value), thresholds: r.thresholds, targets: r.targets, capacities: r.capacities }, '期制リーグにしました。');
          } }),
        ]),
      ])));
      return panel;
    }

    function renderSeasonPlayoffs(d, s) {
      var pf = s.playoffs;
      var panel = el('section', { className: 'panel' }, [el('h3', { text: '入替戦' })]);
      panel.appendChild(el('p', { className: 'muted small', text: '上位の部の下から 2 位（1 番目の枠）と下位の部の 2 位（2 番目の枠）が対戦し、上位の部の選手が勝てば両者とも残留、下位の部の選手が勝てば入れ替わります。上位の部の最下位は自動降格、下位の部の 1 位は自動昇格です（入替戦はありません）。結果は「試合結果」タブで入力します（不戦勝・棄権・延期・訂正も他の試合と同じ）。' }));
      var rows = pf.expected.map(function (x) {
        return el('tr', null, [
          el('th', { scope: 'row', text: divisionLabel(x.upper, s.divisions.length) + '・' + divisionLabel(x.lower, s.divisions.length) }),
          el('td', { text: x.upperName + ' vs ' + x.lowerName }),
          el('td', { text: !x.generated ? '未作成' : !x.matches ? '順位と不一致（組み直しが必要）' : PLAYOFF_STATE_LABEL[x.state] || x.state }),
          el('td', { text: x.winnerName ? '勝者: ' + x.winnerName : '' }),
        ]);
      });
      if (rows.length) {
        panel.appendChild(el('div', { className: 'table-wrap' }, [el('table', { className: 'table' }, [
          el('thead', null, [el('tr', null, ['組', '対戦（今の順位で決まる対戦者）', '状態', '結果'].map(function (h) { return el('th', { scope: 'col', text: h }); }))]),
          el('tbody', null, rows),
        ])]));
      }
      pf.problems.forEach(function (msg) {
        panel.appendChild(el('p', { className: 'error small', text: msg }));
      });
      if (!pf.ready) panel.appendChild(el('p', { className: 'muted small', text: 'リーグの全試合が確定すると、入替戦を組めます。' }));
      var mismatch = pf.expected.some(function (x) {
        return x.generated && !x.matches;
      });
      var buttons = [];
      if (!pf.generated) buttons.push(el('button', { className: 'btn btn--primary', type: 'button', 'data-mut': true, 'data-locked': pf.ready && !pf.problems.length ? null : '1', text: '入替戦を組む', onClick: function () { mutate('generatePlayoffs', { eventId: d.event.id }, function (r) { return '入替戦を ' + r.created + ' 試合組みました。'; }); } }));
      else {
        buttons.push(el('button', { className: mismatch ? 'btn btn--primary' : 'btn', type: 'button', 'data-mut': true, text: '入替戦を組み直す（結果の入っていないときだけ）', onClick: function () { mutate('generatePlayoffs', { eventId: d.event.id, redo: true }, '入替戦を組み直しました。'); } }));
        buttons.push(confirmButton('入替戦を消す', '本当に消す（結果の入っていないときだけ）', function () { mutate('clearPlayoffs', { eventId: d.event.id }, '入替戦を消しました。'); }));
      }
      panel.appendChild(el('div', { className: 'btn-row' }, buttons));
      return panel;
    }

    function renderSeasonNext(d, s) {
      var panel = el('section', { className: 'panel', id: 'season-next' }, [el('h3', { text: '次期（第' + (s.seasonNo + 1) + '期）の配置' })]);
      if (s.next && s.next.exists) {
        panel.appendChild(el('p', { text: '第' + s.next.no + '期は作成済みです（' + formatDateTime(s.next.confirmedAt) + (s.next.confirmedBy ? '・' + s.next.confirmedBy : '') + '）。' }));
        panel.appendChild(el('a', { className: 'btn', href: '#e=' + encodeURIComponent(s.next.eventId), text: '第' + s.next.no + '期の大会を開く' }));
        return panel;
      }
      // 監査 PR-06: 次期の作成が途中で止まった跡（期の行はあるが大会がない）。確定のときに片づけてから作り直す
      var pvNow = state.ui.seasonPreview && state.ui.seasonPreview.eventId === d.event.id ? state.ui.seasonPreview.data : null;
      if (s.next && !s.next.exists && s.next.broken && !(pvNow && pvNow.repair)) panel.appendChild(renderSeasonRepair(s.next.broken, false));
      panel.appendChild(el('p', { className: 'muted small', text: '「次期の配置をプレビュー」→ 必要なら修正（所属・不参加・復帰・新規参加・表示名）→「確定して次期を作成」の順に進めます。確定するまで、次期の所属はどこにも保存しません。同順位が昇格・入替戦の対象やディビジョンの境目にかかるときは、この期の「組み合わせ」タブで順位を手動で決めてください（名前順などで自動では決めません）。' }));
      var pv = state.ui.seasonPreview && state.ui.seasonPreview.eventId === d.event.id ? state.ui.seasonPreview.data : null;
      panel.appendChild(el('div', { className: 'btn-row' }, [
        el('button', { className: 'btn btn--primary', type: 'button', id: 'season-preview', disabled: state.ui.seasonPreviewLoading ? true : null, text: pv ? 'プレビューを更新（修正を反映）' : '次期の配置をプレビュー', onClick: loadSeasonPreview }),
      ]));
      if (!pv) return panel;
      var draft = seasonDraft(d.event.id);
      var head = el('div', { className: 'stack stack--tight', id: 'season-preview-result' }, [
        el('p', { text: '次期: ' + pv.total + ' 人・' + (pv.divisionCount > 1 ? pv.divisionCount + ' 部制' : '1 ディビジョン') + (pv.previousDivisionCount !== pv.divisionCount ? '（今期は ' + (pv.previousDivisionCount > 1 ? pv.previousDivisionCount + ' 部制' : '1 ディビジョン') + '。' + (pv.divisionCount > pv.previousDivisionCount ? 'ディビジョンを増設' : 'ディビジョンを統合') + '）' : '') + '。境目: ' + (pv.thresholds.length ? pv.thresholds.map(function (t, i) { return t + ' 人以上で ' + (i + 2) + ' 部制'; }).join('・') : 'なし（人数によらず 1 ディビジョン）') }),
        el('ul', { className: 'plain-list' }, pv.divisions.map(function (x) {
          return el('li', { text: x.name + ': ' + x.size + ' 人' + (x.target ? '（目標 ' + x.target + ' 人）' : '') + (x.capacity ? '（定員 ' + x.capacity + ' 人）' : '') });
        })),
      ]);
      panel.appendChild(head);
      if (pv.repair) panel.appendChild(renderSeasonRepair(pv.repair, true));
      if (pv.problems.length) {
        panel.appendChild(el('div', { className: 'notice', role: 'alert' }, [el('p', { className: 'error', text: '確定できない理由（解決するまで次期は作れません）:' }), el('ul', { className: 'plain-list' }, pv.problems.map(function (x) { return el('li', { className: 'error small', text: x }); }))]));
      }
      if (pv.warnings.length) panel.appendChild(el('ul', { className: 'plain-list' }, pv.warnings.map(function (x) { return el('li', { className: 'muted small', text: '確認: ' + x }); })));
      var options = [];
      for (var k = 1; k <= Math.max(pv.divisionCount, 1); k++) options.push(k);
      var table = el('table', { className: 'table season-plan' }, [
        el('thead', null, [el('tr', null, ['選手', '今期の所属・順位', '昇降格', '次期（自動）', '次期の所属（手動で変える場合）', '理由', '不参加'].map(function (h) { return el('th', { scope: 'col', text: h }); }))]),
        el('tbody', null, pv.rows.map(function (r) {
          var mv = draft.moves[r.key] || {};
          var sel = el('select', { className: 'input input--auto', 'aria-label': r.name + ' の次期の所属', disabled: r.movement === 'leave' ? true : null }, [el('option', { value: '', text: '自動のまま' })].concat(options.map(function (k) {
            return el('option', { value: String(k), selected: String(mv.division || '') === String(k) ? true : null, text: divisionLabel(k, pv.divisionCount) });
          })));
          var reason = el('input', { className: 'input', maxlength: 200, value: mv.reason || '', placeholder: '理由（必須・運営画面だけ）', 'aria-label': r.name + ' の手動の所属の理由', hidden: !mv.division });
          sel.addEventListener('change', function () {
            if (sel.value) draft.moves[r.key] = { division: Number(sel.value), reason: reason.value };
            else delete draft.moves[r.key];
            reason.hidden = !sel.value;
          });
          reason.addEventListener('input', function () {
            if (draft.moves[r.key]) draft.moves[r.key].reason = reason.value;
          });
          var leave = el('input', { type: 'checkbox', checked: !!draft.leave[r.key], 'aria-label': r.name + ' を次期は不参加にする', disabled: !r.from ? true : null });
          leave.addEventListener('change', function () {
            if (leave.checked) draft.leave[r.key] = true;
            else delete draft.leave[r.key];
          });
          var nameIn = el('input', { className: 'input input--auto season-plan__name', maxlength: 40, value: draft.names[r.key] || '', placeholder: r.name, 'aria-label': r.name + ' の次期の表示名（変える場合）' });
          nameIn.addEventListener('input', function () {
            if (nameIn.value.trim()) draft.names[r.key] = nameIn.value.trim();
            else delete draft.names[r.key];
          });
          return el('tr', { className: r.movement === 'leave' ? 'is-muted' : null }, [
            el('th', { scope: 'row' }, [el('span', { text: r.name }), el('br'), nameIn]),
            el('td', { text: r.from ? r.from.divisionName + ' ' + r.from.rank + '位' + (r.from.tied ? '（同）' : '') + (r.from.withdrawn ? '・' + (r.from.withdrawn.kind === 'disqualified' ? '失格' : '棄権') : '') : '—' }),
            el('td', { text: r.movementLabel }),
            el('td', { text: r.autoDivision ? divisionLabel(r.autoDivision, pv.divisionCount) : '—' }),
            el('td', null, [sel, reason]),
            el('td', { className: 'small', text: r.reasons.join(' / ') }),
            el('td', null, [leave]),
          ]);
        })),
      ]);
      panel.appendChild(el('div', { className: 'table-wrap' }, [table]));
      // 復帰（今期にいない会員）と新規参加
      if (pv.candidates.length) {
        panel.appendChild(el('div', { className: 'stack stack--tight' }, [
          el('p', { className: 'field__label', text: '復帰させる人（以前の期に出ていて、今期にいない会員。同じ会員 ID のまま次期に入ります）' }),
          el('div', { className: 'chips' }, pv.candidates.map(function (c) {
            var cb = el('input', { type: 'checkbox', checked: !!draft.rejoin[c.key] });
            cb.addEventListener('change', function () {
              if (cb.checked) draft.rejoin[c.key] = true;
              else delete draft.rejoin[c.key];
            });
            return el('label', { className: 'check' }, [cb, ' ' + c.name + (c.status === 'left' ? '（脱退）' : '')]);
          })),
        ]));
      }
      var join = el('textarea', { className: 'input', id: 'season-join', rows: 3, placeholder: '新しく参加する人（1 行に 1 名）。新しい会員 ID を作ります（同じ名前の人がいても別人として扱います）' });
      join.value = draft.join || '';
      join.addEventListener('input', function () {
        draft.join = join.value;
      });
      panel.appendChild(field('新規参加', join));
      panel.appendChild(el('p', { className: 'muted small', text: '修正したら「プレビューを更新」を押してください。確定は最後に表示したプレビューの内容で行います（その後に結果や設定が変わった場合は、確定せずにプレビューし直してもらいます）。' }));
      var buttons = [el('button', { className: 'btn', type: 'button', text: 'プレビューを更新（修正を反映）', onClick: loadSeasonPreview })];
      if (pv.canConfirm) {
        buttons.push(el('button', {
          className: 'btn btn--primary',
          type: 'button',
          'data-mut': true,
          id: 'season-confirm',
          'data-locked': pv.ok ? null : '1',
          disabled: pv.ok ? null : true,
          text: '確定して第' + pv.nextSeasonNo + '期を作成',
          onClick: function () {
            if (!win.confirm('この内容で第' + pv.nextSeasonNo + '期の大会を作成します（' + pv.total + ' 人・' + (pv.divisionCount > 1 ? pv.divisionCount + ' 部制' : '1 ディビジョン') + '）。よろしいですか？')) return;
            mutate('confirmNextSeason', { eventId: d.event.id, edits: seasonEditsOf(draft), planVersion: pv.planVersion }, function (r) {
              return r.existing ? '第' + pv.nextSeasonNo + '期はすでに作成されています。その大会を開きます。' : '第' + pv.nextSeasonNo + '期を作成しました。';
            }).then(function (data) {
              if (data && data.eventId) {
                delete state.ui.seasonPreview;
                delete (state.ui.seasonDraft || {})[d.event.id];
              }
            });
          },
        }));
      } else {
        buttons.push(el('span', { className: 'muted small', text: '確定（次期の作成）は、大会の主催者（Google ログイン）か管理者だけが行えます。' }));
      }
      panel.appendChild(el('div', { className: 'btn-row' }, buttons));
      return panel;
    }

    /** 前期の結果が次期の作成後に変わったときの照合（次期の大会の画面） */
    function renderSeasonDrift(d, s, drift) {
      var panel = el('section', { className: 'panel notice', role: 'alert', id: 'season-drift' }, [
        el('h3', { text: '前期の結果が、この期を作った後に変わりました' }),
        el('p', { text: 'この期の所属は自動では変えていません。違いを確認し、反映するか、記録として承認してください（試合が始まったディビジョンの所属は変えられません）。' }),
      ]);
      if (drift.acknowledged) {
        panel.className = 'panel';
        panel.appendChild(el('p', { className: 'muted small', text: '承認済み（' + formatDateTime(drift.acknowledged.at) + '・' + drift.acknowledged.by + '）: ' + drift.acknowledged.reason }));
      }
      drift.problems.forEach(function (x) {
        panel.appendChild(el('p', { className: 'error small', text: '前期の今の結果: ' + x }));
      });
      var picks = state.ui.driftPick || (state.ui.driftPick = {});
      if (drift.diffs.length) {
        panel.appendChild(el('div', { className: 'table-wrap' }, [el('table', { className: 'table' }, [
          el('thead', null, [el('tr', null, ['反映', '選手', 'この期の所属（確定時）', '今の結果で計算した所属', '理由', '反映できない理由'].map(function (h) { return el('th', { scope: 'col', text: h }); }))]),
          el('tbody', null, drift.diffs.map(function (x) {
            var cb = el('input', { type: 'checkbox', checked: !!picks[x.key], disabled: x.canApply ? null : true, 'aria-label': x.name + ' を反映する' });
            cb.addEventListener('change', function () {
              picks[x.key] = cb.checked;
            });
            return el('tr', null, [el('td', null, [cb]), el('th', { scope: 'row', text: x.name }), el('td', { text: x.confirmedName }), el('td', { text: x.nowName }), el('td', { className: 'small', text: (x.reasons || []).join(' / ') }), el('td', { className: 'small', text: x.lock || '' })]);
          })),
        ])]));
      } else {
        panel.appendChild(el('p', { className: 'muted small', text: '所属の違いはありません（順位・入替戦の結果だけが変わりました）。記録として承認してください。' }));
      }
      if (!s.canEdit) return panel;
      // 前期・この期の保存待ちがある間、表示中の内容を読んだ後に試合結果が保存されたときは送らない（古い前期の結果で所属を変えない）
      var blocked = function () {
        if (queuePending(d.event.id) || (s.prevEventId && queuePending(s.prevEventId))) return true;
        // 表示中の内容を読み始めた後に、どこかで保存待ちが保存できた: 前期の結果が変わったかもしれない
        if (state.detailSavedEpoch === queueSavedEpoch) return false;
        toast('error', '試合結果が保存されたため、前期の結果との違いを読み直します。確かめてから、もう一度押してください。');
        loadDetail(d.event.id, true);
        return true;
      };
      var reason = el('input', { className: 'input', id: 'drift-reason', maxlength: 200, placeholder: '理由（必須）' });
      panel.appendChild(field('理由（記録に残ります。運営画面だけ）', reason));
      panel.appendChild(el('div', { className: 'btn-row' }, [
        el('button', { className: 'btn btn--primary', type: 'button', 'data-mut': true, text: 'チェックした選手の所属を反映', onClick: function () {
          if (blocked()) return;
          var apply = drift.diffs.filter(function (x) { return picks[x.key] && x.canApply; }).map(function (x) { return x.key; });
          mutate('reconcileNextSeason', { eventId: d.event.id, rev: s.seasonRev, apply: apply, reason: reason.value }, function (r) { return r.applied + ' 人の所属を反映しました。'; });
        } }),
        el('button', { className: 'btn', type: 'button', 'data-mut': true, text: '残りは記録として承認（所属は変えない）', onClick: function () {
          if (blocked()) return;
          var apply = drift.diffs.filter(function (x) { return picks[x.key] && x.canApply; }).map(function (x) { return x.key; });
          mutate('reconcileNextSeason', { eventId: d.event.id, rev: s.seasonRev, apply: apply, acknowledge: true, reason: reason.value }, '承認を記録しました。');
        } }),
      ]));
      return panel;
    }

    /** この期を作ったときの確定の記録（前期の所属・順位・昇降格・新しい所属・理由） */
    function renderSeasonPlan(s) {
      var plan = s.plan;
      var panel = el('section', { className: 'panel' }, [
        el('h3', { text: 'この期の配置の根拠（第' + (s.seasonNo - 1) + '期から確定）' }),
        el('p', { className: 'muted small', text: '確定: ' + formatDateTime(plan.confirmedAt) + (plan.confirmedBy ? '・' + plan.confirmedBy : '') + '。' + (s.prevEventId ? '' : '') }),
      ]);
      if (plan.playoffs && plan.playoffs.length) {
        panel.appendChild(el('ul', { className: 'plain-list' }, plan.playoffs.map(function (x) {
          return el('li', { className: 'small', text: divisionLabel(x.upper, 2) + '・' + divisionLabel(x.lower, 2) + 'の入替戦: ' + (PLAYOFF_STATE_LABEL[x.state] || x.state) + (x.resultType ? '（' + (RESULT_TYPE_LABEL[x.resultType] || x.resultType) + '）' : '') + (x.confirmedAt ? '・確定 ' + formatDateTime(x.confirmedAt) : '') });
        })));
      }
      panel.appendChild(el('div', { className: 'table-wrap' }, [el('table', { className: 'table' }, [
        el('thead', null, [el('tr', null, ['選手', '前期の所属・順位', '昇降格', 'この期の所属', '理由'].map(function (h) { return el('th', { scope: 'col', text: h }); }))]),
        el('tbody', null, plan.rows.map(function (r) {
          return el('tr', null, [
            el('th', { scope: 'row', text: r.name }),
            el('td', { text: r.from ? r.from.divisionName + ' ' + r.from.rank + '位' : '—' }),
            el('td', { text: MOVE_LABEL[r.movement] || r.movement }),
            el('td', { text: r.newDivision ? divisionLabel(r.newDivision, plan.divisionCount) : '—' }),
            el('td', { className: 'small', text: (r.reasons || []).join(' / ') }),
          ]);
        })),
      ])]));
      (plan.log || []).forEach(function (l) {
        panel.appendChild(el('p', { className: 'muted small', text: '照合 ' + formatDateTime(l.at) + '・' + l.by + ': ' + (l.applied.length ? l.applied.map(function (a) { return a.name + ' ' + divisionLabel(a.from, plan.divisionCount) + '→' + divisionLabel(a.to, plan.divisionCount); }).join('、') + ' を反映' : '') + (l.acknowledged ? (l.applied.length ? '・' : '') + '記録として承認' : '') + '（' + l.reason + '）' }));
      });
      return panel;
    }

    function renderSeasonSettings(d, s) {
      var c = s.league.config;
      var name = el('input', { className: 'input', id: 'league-name', maxlength: 60, value: s.league.name });
      var cycles = el('select', { className: 'input input--short', id: 'league-cycles' }, [1, 2].map(function (n) {
        return el('option', { value: String(n), text: n + ' 回', selected: c.cycles === n ? true : null });
      }));
      var rules = seasonRuleFields('league', c);
      return el('section', { className: 'panel' }, [
        el('h3', { text: '期制リーグの設定（主催者・管理者）' }),
        el('p', { className: 'muted small', text: '次期の配置の計算と、これから作る期に使います。作成済みの期の試合・段階は変えません（今期の総当たりの回数・勝ち点は「形式」タブ）。' }),
        el('div', { className: 'form' }, [field('期制リーグの名前', name), field('次期からの総当たりの回数', cycles)].concat(rules.nodes, [
          el('div', { className: 'btn-row' }, [
            el('button', { className: 'btn btn--primary', type: 'button', 'data-mut': true, text: '設定を保存', onClick: function () {
              var r = rules.value();
              mutate('updateLeagueSettings', { eventId: d.event.id, rev: s.league.rev, name: name.value, cycles: Number(cycles.value), thresholds: r.thresholds, targets: r.targets, capacities: r.capacities }, '期制リーグの設定を保存しました。').then(function (data) {
                if (data) delete state.ui.seasonPreview;
              });
            } }),
          ]),
        ])),
      ]);
    }

    function renderSeasonMembers(d, s) {
      var panel = el('section', { className: 'panel' }, [
        el('h3', { text: '会員 ID（期をまたぐ選手の対応）' }),
        el('p', { className: 'muted small', text: '選手を追加すると新しい会員 ID を付けます（名前が同じでも別の会員）。以前の期の会員と同じ人なら、主催者が「付け替え」で以前の会員 ID に結び付けてください。' }),
      ]);
      var others = s.otherMembers || [];
      panel.appendChild(el('div', { className: 'table-wrap' }, [el('table', { className: 'table' }, [
        el('thead', null, [el('tr', null, ['選手', '会員 ID（末尾）', s.canEdit && others.length ? '以前の会員に付け替え' : ''].map(function (h) { return el('th', { scope: 'col', text: h }); }))]),
        el('tbody', null, (s.members || []).map(function (m) {
          var cells = [el('th', { scope: 'row', text: m.name }), el('td', { className: 'mono', text: m.memberId ? '…' + m.memberId.slice(-6) : '（未付与）' })];
          if (s.canEdit && others.length) {
            var sel = el('select', { className: 'input input--auto', 'aria-label': m.name + ' を以前の会員に付け替える' }, [el('option', { value: '', text: '—' })].concat(others.map(function (o) {
              return el('option', { value: o.memberId, text: o.name + '（…' + o.memberId.slice(-6) + (o.status === 'left' ? '・脱退' : '') + '）' });
            })));
            cells.push(el('td', null, [sel, el('button', { className: 'btn btn--small', type: 'button', 'data-mut': true, text: '付け替え', onClick: function () {
              if (!sel.value) return;
              mutate('setPlayerMember', { eventId: d.event.id, playerId: m.playerId, rev: m.rev, memberId: sel.value }, '付け替えました。');
            } })]));
          } else cells.push(el('td', { text: '' }));
          return el('tr', null, cells);
        })),
      ])]));
      return panel;
    }

    function renderHistory() {
      var d = state.detail;
      // 差分応答を当てた表示は履歴が古い: 読み直す
      // （古い履歴は表示しない。読み込みに失敗したら、押して読み直してもらう）
      if (d.historyOmitted) {
        if (!d.historyRequested && !state.busy) {
          d.historyRequested = true;
          loadDetail(d.event.id, true);
          return el('p', { className: 'muted', text: '履歴を読み込んでいます…' });
        }
        return el('section', { className: 'panel' }, [
          el('p', { className: 'muted', text: '履歴を読み込めていません。' }),
          el('button', { className: 'btn', type: 'button', text: '履歴を読み込む', onClick: function () { d.historyRequested = false; render(); } }),
        ]);
      }
      var panel = el('section', { className: 'panel' }, [el('h3', { text: '変更履歴（直近 ' + d.history.length + ' 件）' })]);
      if (!d.history.length) panel.appendChild(el('p', { className: 'muted', text: '履歴はありません。' }));
      var list = el('ol', { className: 'history' });
      d.history.forEach(function (h) {
        list.appendChild(el('li', null, [el('span', { className: 'muted small', text: formatDateTime(h.at) + '・' + h.actor }), el('span', { text: h.action + ' ' + h.entity + (h.entityId ? ' ' + h.entityId : '') })]));
      });
      panel.appendChild(list);
      return panel;
    }

    render();
    loadBoot();
    return { state: state };
  }

  global.TPAdmin = { checkResult: checkResult, checkFixed: checkFixed, createApi: createApi, resolveTimeouts: resolveTimeouts, legsToWin: legsToWin, parseHash: parseHash, eventUrl: eventUrl, decodeJwtPayload: decodeJwtPayload, createFetchRunner: createFetchRunner };

  if (global.document && global.TPOC_ADMIN_CONFIG) {
    var go = function () {
      var config = global.TPOC_ADMIN_CONFIG;
      if (!ENDPOINT_PATTERN.test(String(config.endpoint || ''))) {
        global.document.getElementById('app').textContent =
          '設定エラー: admin/config.js の endpoint に運営用 Web アプリの URL（https://script.google.com/macros/s/…/exec）を設定してください。';
        return;
      }
      global.__tpocAdmin = startApp(global.document, global, config);
    };
    if (global.document.readyState === 'loading') global.document.addEventListener('DOMContentLoaded', go);
    else go();
  }
})(typeof window !== 'undefined' ? window : this);
