/**
 * @OnlyCurrentDoc
 *
 * kuma-api.gs — くまの記録 の API(Google Apps Script に貼る、ただ 1 つのファイル)
 *
 * 使い方(くわしくは SETUP.md の 1)
 *   1. Google スプレッドシートの「拡張機能 → Apps Script」を開き、最初からある「コード.gs」の中身を
 *      全部消して、このファイルの中身を全部貼る
 *   2. 「プロジェクトの設定(歯車)→ スクリプト プロパティ」に FAMILY_CODE(家族コード)を追加する
 *   3. 関数 setup を一度実行する(シートが作られ、確認の結果が「実行ログ」に出る)
 *   4. デプロイ → 新しいデプロイ → ウェブアプリ(次のユーザーとして実行: 自分 / アクセスできるユーザー: 全員)
 *
 * このファイルは書き換えなくてよい。家族コードはコードではなくスクリプト プロパティに置くので、
 * 新しい版のコードに貼り替えても家族コードは消えない。
 * 先頭の @OnlyCurrentDoc は「このスプレッドシートだけを使う」という宣言(許可の範囲が狭くなる)。
 *
 * 記録するのは家族(サポーター)。本人の端末には「くまとひとこと」だけを返し、記録の中身は渡さない。
 * 後半の Core(API 本体)は、ローカル開発サーバー(dev/server.js)からも同じコードで呼ばれる。
 * Apps Script の V8 で確実に動くよう、?. や ?? は使わない。
 */

var TIME_ZONE = 'Asia/Tokyo';

/* =====================================================================
 * 1. Apps Script の入口
 * ===================================================================== */

/** 初回(とプログラムを貼り替えた時)に一度だけ実行: シートを作り、設定を確かめて結果を実行ログに出す。何度実行しても壊れない */
function setup() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) throw new Error('スプレッドシートのメニュー「拡張機能 → Apps Script」から開いたプロジェクトで実行してください');
  var store = new SheetStore(ss);
  Object.keys(Core.TABLES).forEach(function (name) { store.sheet(name); });
  var existing = store.all('settings').map(function (r) { return String(r.key); });
  Object.keys(Core.DEFAULT_SETTINGS).forEach(function (k) {
    if (existing.indexOf(k) < 0) store.insert('settings', { key: k, value: Core.DEFAULT_SETTINGS[k] });
  });
  // 最初からある空の「シート1」は紛らわしいので消す(中身があるシートには触らない)
  ss.getSheets().forEach(function (sh) {
    if (!Core.TABLES[sh.getName()] && sh.getLastRow() === 0 && ss.getSheets().length > 1) {
      try { ss.deleteSheet(sh); } catch (e) { /* 消せなくても害はない */ }
    }
  });

  var lines = ['', '===== setup の結果 ====='];
  lines.push('✓ シート: ' + ss.getSheets().map(function (s) { return s.getName(); }).join(', '));
  var old = ss.getSheets().map(function (s) { return s.getName(); }).filter(function (n) { return n === 'daily_log' || n === 'med_event'; });
  if (old.length) lines.push('・ ' + old.join(', ') + ' は前の版のシートです。今の版では使わないので、消してもかまいません');
  var code = familyCode();
  if (!code) lines.push('✗ 家族コードがまだです。左の歯車「プロジェクトの設定」→「スクリプト プロパティ」に FAMILY_CODE を追加してください');
  else if (code.length < 8) lines.push('△ 家族コード: 設定済み(' + code.length + '文字)。8文字以上にするとより安全です');
  else lines.push('✓ 家族コード: 設定済み(' + code.length + '文字)');
  var tz = Session.getScriptTimeZone();
  // Etc/GMT-9 なども日本時間(+09:00、夏時間なし)と同じなので ✓ とする
  var jst = tz === TIME_ZONE || Utilities.formatDate(new Date(), tz, 'Z') === '+0900';
  lines.push(jst ? '✓ タイムゾーン: ' + tz + (tz === TIME_ZONE ? '' : '(日本時間と同じ +09:00)')
    : '△ タイムゾーン: ' + tz + '(このままでも動きます。気になる時は SETUP.md の「タイムゾーンを日本にする」)');
  lines.push(code ? '→ 次は右上の「デプロイ」です(初めては「新しいデプロイ」、貼り替えた時は「デプロイを管理」→ 新バージョン)'
    : '→ 家族コードを追加したら、もう一度 setup を実行して ✓ になるか確かめてください');
  Logger.log(lines.join('\n'));
}

function familyCode() {
  var v = PropertiesService.getScriptProperties().getProperty('FAMILY_CODE');
  return v ? String(v).trim() : '';
}

function doGet(e) {
  var p = (e && e.parameter) || {};
  if (!p.action) {
    return respond({ ok: true, message: 'Recording Health API', version: Core.VERSION, family_code: familyCode() ? '設定済み' : '未設定', time: new Date().toISOString() });
  }
  var req = {};
  Object.keys(p).forEach(function (k) { req[k] = p[k]; });
  if (p.payload) { try { Object.assign(req, JSON.parse(p.payload)); } catch (err) { /* 無視 */ } }
  if (p.action === 'need') {
    // ショートカットの最初の確認: いま眠りと歩数を送る必要があるか(1 日 1〜2 回にするため)
    var r = handleRequest(req);
    return ContentService.createTextOutput(r && r.ok ? r.send : 'yes').setMimeType(ContentService.MimeType.TEXT);
  }
  return respond(handleRequest(req));
}

function doPost(e) {
  var req = {};
  var body = e && e.postData ? e.postData.contents : '';
  if (body) {
    try { req = JSON.parse(body); } catch (err) { req = (e && e.parameter) || {}; }
  } else {
    req = (e && e.parameter) || {};
  }
  return respond(handleRequest(req));
}

function handleRequest(req) {
  var lock = LockService.getScriptLock();
  try { lock.waitLock(30000); }
  catch (err) { return { ok: false, error: 'busy', message: '混み合っています。少し待ってもう一度お試しください' }; }
  try {
    return Core.handle(req, new SheetStore(SpreadsheetApp.getActiveSpreadsheet()), makeEnv());
  } finally {
    lock.releaseLock();
  }
}

function respond(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function makeEnv() {
  return {
    familyCode: familyCode(),
    now: function () { return new Date().toISOString(); },
    // 論理日(午前4時区切り)
    today: function () { return Utilities.formatDate(new Date(Date.now() - 4 * 3600 * 1000), TIME_ZONE, 'yyyy-MM-dd'); },
    uuid: function () { return Utilities.getUuid(); },
    sha256: function (s) {
      var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(s), Utilities.Charset.UTF_8);
      return bytes.map(function (b) { var v = (b < 0 ? b + 256 : b).toString(16); return v.length < 2 ? '0' + v : v; }).join('');
    },
    randomToken: function () { return (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, ''); }
  };
}

/**
 * SheetStore — シートをテーブルとして読み書きする。
 * すべてのセルを「書式なしテキスト」にして、日付や数字の自動変換を防ぐ。
 */
function SheetStore(ss) {
  this.ss = ss;
  this.cache = {};
  this.checked = {};
}

SheetStore.prototype.sheet = function (name) {
  var sh = this.ss.getSheetByName(name);
  var headers = Core.TABLES[name];
  if (!headers) throw new Error('不明なテーブル: ' + name);
  if (!sh) {
    sh = this.ss.insertSheet(name);
    if (sh.getMaxColumns() < headers.length) sh.insertColumnsAfter(sh.getMaxColumns(), headers.length - sh.getMaxColumns());
    sh.getRange(1, 1, sh.getMaxRows(), sh.getMaxColumns()).setNumberFormat('@');
    sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
    sh.setFrozenRows(1);
  } else if (!this.checked[name]) {
    // コードの更新で列が増えた時は、足りない見出しを右端に足す(既存の列と記録はそのまま)
    var cols = sh.getLastColumn();
    if (cols < headers.length) {
      if (sh.getMaxColumns() < headers.length) sh.insertColumnsAfter(sh.getMaxColumns(), headers.length - sh.getMaxColumns());
      sh.getRange(1, cols + 1, sh.getMaxRows(), headers.length - cols).setNumberFormat('@');
      sh.getRange(1, cols + 1, 1, headers.length - cols).setValues([headers.slice(cols)]).setFontWeight('bold');
    }
  }
  this.checked[name] = true;
  return sh;
};

// 先頭の n 列を、空でない行だけ読む(n を省くと全部の列)
SheetStore.prototype.readRows = function (name, n) {
  var sh = this.sheet(name);
  var headers = Core.TABLES[name].slice(0, n || Core.TABLES[name].length);
  var rows = [];
  var lastRow = sh.getLastRow();
  if (lastRow >= 2) {
    var values = sh.getRange(2, 1, lastRow - 1, headers.length).getValues();
    for (var i = 0; i < values.length; i++) {
      var obj = rowObject(headers, values[i]);
      if (obj) { obj._row = i + 2; rows.push(obj); }
    }
  }
  return rows;
};

SheetStore.prototype.all = function (name) {
  if (!this.cache[name]) this.cache[name] = this.readRows(name);
  return this.cache[name];
};

// 先頭の n 列だけを読む(画像の一覧など、大きなデータの列まで読みたくない時)
SheetStore.prototype.head = function (name, n) {
  if (this.cache[name]) return this.cache[name];
  var key = name + '#' + n;
  if (!this.cache[key]) this.cache[key] = this.readRows(name, n);
  return this.cache[key];
};

// keyField が keyValue の行を 1 行だけ読む(全部は読まない)
SheetStore.prototype.find = function (name, keyField, keyValue) {
  var headers = Core.TABLES[name];
  var sh = this.sheet(name);
  var col = headers.indexOf(keyField) + 1;
  var lastRow = sh.getLastRow();
  if (col < 1 || lastRow < 2) return null;
  var keys = sh.getRange(2, col, lastRow - 1, 1).getValues();
  for (var i = 0; i < keys.length; i++) {
    if (String(keys[i][0]) === String(keyValue)) {
      var obj = rowObject(headers, sh.getRange(i + 2, 1, 1, headers.length).getValues()[0]) || {};
      obj._row = i + 2;
      return obj;
    }
  }
  return null;
};

// キャッシュを捨てる。keepAll のときは、全部の列を読んだキャッシュ(書き換えた行も反映ずみ)は残す
SheetStore.prototype.forget = function (name, keepAll) {
  var self = this;
  Object.keys(this.cache).forEach(function (k) {
    if (k.indexOf(name + '#') === 0 || (k === name && !keepAll)) delete self.cache[k];
  });
};

SheetStore.prototype.insert = function (name, obj) {
  var sh = this.sheet(name);
  var headers = Core.TABLES[name];
  var row = headers.map(function (h) { return toCell(obj[h]); });
  var r = sh.getLastRow() + 1;
  sh.getRange(r, 1, 1, headers.length).setNumberFormat('@').setValues([row]);
  this.forget(name);
};

SheetStore.prototype.update = function (name, keyField, keyValue, patch) {
  var headers = Core.TABLES[name];
  var found = null;
  if (this.cache[name]) {
    var rows = this.cache[name];
    for (var i = 0; i < rows.length; i++) {
      if (String(rows[i][keyField]) === String(keyValue)) { found = rows[i]; break; }
    }
  } else {
    found = this.find(name, keyField, keyValue);
  }
  if (!found) return false;
  Object.keys(patch).forEach(function (k) { if (headers.indexOf(k) >= 0) found[k] = patch[k]; });
  var row = headers.map(function (h) { return toCell(found[h]); });
  this.sheet(name).getRange(found._row, 1, 1, headers.length).setNumberFormat('@').setValues([row]);
  this.forget(name, true);
  return true;
};

function rowObject(headers, values) {
  var obj = {}, empty = true;
  for (var c = 0; c < headers.length; c++) {
    var v = values[c];
    if (v instanceof Date) v = Utilities.formatDate(v, TIME_ZONE, "yyyy-MM-dd'T'HH:mm");
    if (v !== '' && v !== null && v !== undefined) empty = false;
    obj[headers[c]] = v;
  }
  return empty ? null : obj;
}

function toCell(v) {
  if (v === null || v === undefined) return '';
  if (v === true) return '1';
  if (v === false) return '0';
  if (typeof v === 'object') v = JSON.stringify(v);
  v = String(v);
  // = + - @ で始まる文字はスプレッドシートが数式として読もうとするので、先頭に ' を付けて文字のまま入れる
  // (' はセルに表示されず、読み出した値にも入らない)。-5 のような数字はそのまま
  if (/^[=+\-@]/.test(v) && !/^-?\d+(\.\d+)?$/.test(v)) return "'" + v;
  return v;
}

/* =====================================================================
 * 2. Core — API 本体(プラットフォーム非依存)
 *
 *   Core.handle(req, store, env) -> レスポンスオブジェクト
 *     req   : { action, token, ...パラメータ }
 *     store : { all(table), insert(table,obj), update(table,keyField,keyValue,patch) }
 *             あれば head(table, n) と find(table, keyField, keyValue) も使う(大きな画像のデータを読まないため)
 *     env   : { familyCode, now(), today(), uuid(), sha256(str), randomToken() }
 *
 * 日付は「論理日」(午前4時区切り)の "YYYY-MM-DD" 文字列。時刻は "HH:MM"。
 * ===================================================================== */
var Core = (function () {
  var VERSION = 20;
  var IMAGE_PARTS = 10;       // 1 枚の画像を最大 10 個のセルに分けて入れる
  var IMAGE_CHUNK = 40000;    // 1 セルに入れる文字数(セルの上限は 50,000 文字)
  var IMAGE_META_COLS = 7;    // 画像の表の、データ以外の列の数
  var imageCols = ['id', 'name', 'mime', 'w', 'h', 'created_at', 'deleted'];
  for (var ic = 0; ic < IMAGE_PARTS; ic++) imageCols.push('d' + ic);
  // StrivePD のスクショ。week = その週の月曜日(StrivePD の「週」と同じ、月曜〜日曜の区切り)、by = 送った人の役割
  var STRIVE_META_COLS = 9;
  var striveCols = ['id', 'week', 'name', 'mime', 'w', 'h', 'by', 'created_at', 'deleted'];
  for (var sc = 0; sc < IMAGE_PARTS; sc++) striveCols.push('d' + sc);
  // 比較用: 記録する人(症状のない人)自身の StrivePD のスクショ。本人の分(strive)とは別のシートに入れ、本人の端末からは読めない。
  // owner = 送る前に「私のスクショです」と確かめた人の名前
  var REF_META_COLS = 10;
  var refCols = ['id', 'week', 'name', 'mime', 'w', 'h', 'by', 'owner', 'created_at', 'deleted'];
  for (var rc = 0; rc < IMAGE_PARTS; rc++) refCols.push('d' + rc);

  var TABLES = {
    devices:      ['id', 'token_hash', 'role', 'name', 'created_at', 'last_seen'],
    // 家族の観察(1 日 1 行)。本人には何もたずねない
    observe:      ['date', 'wake_time', 'getup', 'gait', 'lying', 'outing', 'meal', 'movement',
                   'med_morning', 'med_extra', 'med_night', 'prn', 'alcohol',
                   'easy_times', 'good_note', 'complaint', 'complaint_note', 'recorded_by', 'updated_at',
                   // v4 で右に足した列(カテゴリーごとの備考、寝る前の間食、他の薬(頓服など)の時刻と名前)
                   'note_morning', 'note_day', 'note_meds', 'note_alcohol', 'night_snack', 'prn_times',
                   // v5: 仕事・習い事(会社出勤、残業、習い事、バレエ)
                   'activity',
                   // v12: 早く休んだ日(寝る前の薬が 18 時より前で、記録する人が「合っている」と確かめた日 = 1)
                   'early_bed',
                   // v19: 夜のようす(布団に入った時刻、寝るまでのようす、お風呂、夜の備考、寝つき)
                   'bed_time', 'evening', 'bath', 'note_night', 'sleep_onset'],
    // iPhone / Apple Watch から自動で届く値(1 日 1 行)。列は右に足していく(前の版のシートとそろえるため)
    health_daily: ['date', 'sleep_min', 'inbed_min', 'awakenings', 'deep_min', 'rem_min', 'bed_start', 'bed_end',
                   'steps', 'steadiness', 'resting_hr', 'hrv', 'move_score', 'source', 'updated_at', 'nap_min', 'walking_speed',
                   'walk_asym', 'double_support', 'step_length', 'metric_series'],
    memo:         ['id', 'date', 'ts', 'text', 'deleted', 'created_at'],
    // 天気と気圧(1 日 1 行、0 時区切りのその日)。記録する人のアプリが天気のサービス(Open-Meteo)から取って送る。
    // p_ = 海面気圧 hPa(平均・最低・最高・その日の中で下がった幅)、t_ = 気温 ℃、humidity = 湿度 %、precip = 降水量 mm、
    // wcode = 天気の種類(WMO の番号)、hourly = 1 時間ごとの { p: [...], t: [...] }、final = 1 ならその日の分がそろった
    weather:      ['date', 'place', 'p_mean', 'p_min', 'p_max', 'p_drop', 't_max', 't_min', 't_mean', 'humidity', 'precip', 'wcode', 'hourly', 'final', 'updated_at'],
    reaction:     ['id', 'date', 'from_name', 'type', 'message', 'seen', 'created_at', 'label', 'image'],
    settings:     ['key', 'value'],
    image:        imageCols,
    // StrivePD の「週」と「日」の画面のスクショ(本人が毎週アップする。分析用)。画像のデータは右の列に分けて入れる
    strive:       striveCols,
    // 比較用: 記録する人自身の StrivePD のスクショ(本人の分とは混ぜない)
    strive_ref:   refCols,
    // StrivePD のスクショの元のファイルの指紋(SHA-256)。kind = patient(本人の分)か ref(比較用)。
    // 同じ画像が、本人の分と比較用の両方に入らないように確かめる(同じ所に 2 回入るのも止める)
    shot_hash:    ['hash', 'kind', 'id', 'created_at'],
    // StrivePD のスクショに写っている日付(iPhone の中で画面の文字を読んだ結果か、記録する人が直した日付)。
    // kind = patient(本人の分)か ref(比較用)、skind = day(日の画面)・week(週の画面)・range(2週間など)、sdate〜sto = 写っている期間、
    // smon = 日の画面の「モニタリング時間」(分。-1 = 読めなかった、空 = まだ読んでいない)。同じ日の画像が 2 枚以上ある時は、smon の長い方を使う
    shot_date:    ['id', 'kind', 'sdate', 'sto', 'skind', 'smon', 'by', 'updated_at']
  };

  var DEFAULT_SETTINGS = {
    app_title: '',                         // 記録する人の画面のタイトル(空なら「くまの記録」。本人の画面には出ない)
    patient_name: '',
    supporter_name: '',
    med2_label: '',                        // 3 つ目の薬のボタン名(空なら「朝の薬」「寝る前の薬」の 2 つだけ)
    next_appointment: '',
    last_appointment: '',
    report_note: '',                       // レポートの最初に印刷する、家族から先生へのひとこと
    card_order: '',                        // 記録画面のカテゴリーの並び順(カンマ区切り。空なら最初の並び)
    start_date: '2026-10-31',              // 記録の正式な開始日。これより前の日は記録・表示しない
    health_per_day: '2',                   // 眠りと歩数を自動で送る回数(1 = 朝4時以降に1回、2 = 朝4時〜と夕方4時〜に1回ずつ)
    health_shortcut_url: '',               // サポーターが作って共有したショートカットの iCloud リンク
    health_shortcut_name: 'KMヘルスチェック送信', // そのショートカットの名前(アプリから試しに実行するのに使う)
    health_consent: '0',                   // 本人の同意(1 = 同意している)。同意できるのは本人の端末だけ
    health_consent_at: '',
    health_consent_by: '',
    health_last_at: '',                    // 最後に健康データを保存した時刻と、その内容の短い説明
    health_last: '',
    health_try_at: '',                     // 同意の前に届いた(保存しなかった)試しの送信
    health_try: '',
    image_config: '',                      // サイトで選んだ画像とリアクションの種類(JSON)
    weather_place: '',                     // 天気と気圧を調べる場所 "緯度,経度"(小数 2 桁 = 約 1km の粗さ)。空なら調べない
    strive_on: '0',                        // StrivePD のスクショの案内(1 = 毎週日曜日に、本人と記録する人の画面に出す)
    strive_thanks: '',                     // 本人が送り終えた時に届くお礼のスタンプ(JSON { list: [{ type, label, image }], message })。
                                           // 何種類か選ぶと週ごとに順番に届く。message は 1 行に 1 つ(週ごとに順番に)。空なら送らない
    strive_ask: '',                        // 記録する人が「きょう本人の画面に案内を出す」を押した日(日曜日のほかに、その日も出す)
    strive_ask_msg: '',                    // 案内の日に本人の画面に出す、記録する人からのお願いのことば(1 行に 1 つ。週ごとに順番に)
    strive_done_week: '',                  // 送り終わった、いちばん新しい週(月曜日の日付)
    strive_stamps: '',                     // 本人に届けたお礼のスタンプの控え(JSON { 週の月曜日: { type, label, image, message, from, at } })。本人のスタンプ帳に出す
    // StrivePD のアップ画面: アップ前・アップ後に本人に出す画像(1 画面に 4 つまで)とことばの組み合わせ(20 種類まで)。
    // JSON [{ id, before: { images: [...], message }, after: { images: [...], message } }]。saveScreens でだけ変わる
    strive_screens: '',
    strive_screen_days: '',                // カレンダーで指定した日(JSON { 'YYYY-MM-DD': 組み合わせの id })。指定のない日は、送ってもらう週ごとのランダム
    strive_done_screen: ''                 // 送り終わった週と、その時に出ていた組み合わせ(JSON { week, id })。アップ後の画面をその組み合わせに固定する
  };
  // saveSettings では変えられない設定(それぞれ専用の操作でだけ変わる)
  var PROTECTED_SETTINGS = { health_consent: 1, health_consent_at: 1, health_consent_by: 1, health_last_at: 1, health_last: 1,
    health_try_at: 1, health_try: 1, image_config: 1, strive_done_week: 1, strive_stamps: 1,
    strive_screens: 1, strive_screen_days: 1, strive_done_screen: 1 };
  // 本人の端末に渡す設定(記録の中身や、先生へのメモは渡さない)。本人の名前は、本人の端末のログイン画面のボタンに使う
  var PATIENT_SETTINGS = ['patient_name', 'supporter_name','health_shortcut_url', 'health_shortcut_name', 'health_consent', 'health_consent_at', 'health_last_at', 'image_config'];

  // 観察の項目。数字の範囲は [最小, 最大]
  // evening = 寝るまでのようす(0 おだやか / 1 少しつらそう / 2 つらそう)、bath = お風呂(0 入らなかった / 1 シャワー / 2 湯ぶね)、
  // sleep_onset = 寝つき(0 すぐ眠れた / 1 少し時間がかかった / 2 なかなか眠れなかった。見ていて分かった日だけ)
  var OBS_SCALES = { getup: [0, 2], gait: [0, 2], lying: [0, 3], outing: [0, 2], meal: [0, 4], movement: [1, 5], alcohol: [0, 1], night_snack: [0, 1], early_bed: [0, 1],
    evening: [0, 2], bath: [0, 2], sleep_onset: [0, 2] };
  var OBS_SETS = { easy_times: ['morning', 'noon', 'evening', 'night'], complaint: ['pain', 'dizzy', 'other'],
    activity: ['work', 'overtime', 'lesson', 'ballet'] };
  // 備考: good_note = 楽そうだった時間・できたこと、complaint_note = 見た目と本人のことば、ほかはカテゴリーの名前どおり
  var OBS_TEXTS = { good_note: 500, complaint_note: 500, note_morning: 500, note_day: 500, note_night: 500, note_meds: 500, note_alcohol: 500 };
  // 時刻の項目: wake_time = 起きてきた時刻、bed_time = 布団に入った時刻(深夜 0〜3 時台は、その日の夜の続き)
  var OBS_TIMES = { wake_time: '起きてきた時刻', bed_time: '布団に入った時刻' };
  var MED_FIELDS = ['med_morning', 'med_extra', 'med_night'];
  // 薬: 朝は "all" (分けて書く薬も)全部 / "part" 一部 / "noc" その薬以外を飲んだ。夜は "yes" 飲んだ / "part" 一部 / "no" 飲まなかった。
  // 時刻は "all 08:10" のように後ろに付ける(v3 の朝の "yes" も読めるように残す)
  var MED_RE = /^(?:(?:yes|all|part|noc)(?: (?:[01]\d|2[0-3]):[0-5]\d)?|no)$/;
  // 他の薬(頓服など)1 回分: "13:20" か、名前つきの "13:20 痛み止め"(名前は 30 文字まで)
  var PRN_ITEM_RE = /^(?:[01]\d|2[0-3]):[0-5]\d(?: [^,]{1,30})?$/;
  // 寝る前の薬が「早い」時刻(朝 4 時〜夕方 17 時台)。深夜 0〜3 時台は前の日の夜の続きなので含めない
  var EARLY_NIGHT_RE = /^(?:yes|part) (?:0[4-9]|1[0-7]):[0-5]\d$/;
  var SLOT_KEYS = ['title', 'loading', 'normal', 'sleepy', 'love', 'happy', 'role_patient', 'role_supporter'];
  var HEALTH_SCALARS = ['steadiness', 'resting_hr', 'hrv', 'move_score', 'walking_speed', 'walk_asym', 'double_support', 'step_length'];
  var HEALTH_TEXT = { steadiness: 1 };
  var SLEEP_FIELDS = ['sleep_min', 'inbed_min', 'awakenings', 'deep_min', 'rem_min', 'bed_start', 'bed_end', 'nap_min'];

  function isReactionType(s) { return typeof s === 'string' && /^[a-z0-9_-]{1,32}$/i.test(s); }

  // ---------- 小さなユーティリティ ----------
  function isBlank(v) { return v === null || v === undefined || v === ''; }
  // "4,021" や "4021 歩" のような値も数字として読む
  function numText(v) { return String(v).replace(/[,\s]/g, ''); }
  function toInt(v) {
    if (isBlank(v)) return null;
    var n = parseInt(numText(v), 10);
    return isNaN(n) ? null : n;
  }
  function toNum(v) {
    if (isBlank(v)) return null;
    var n = parseFloat(numText(v));
    return isNaN(n) ? null : n;
  }
  function toStr(v) { return isBlank(v) ? '' : String(v); }
  function truthy(v) { return v === true || v === 1 || v === '1' || v === 'true'; }
  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  function isDateStr(s) { return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s); }
  function isTimeStr(s) { return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(s); }
  function isHm(s) { return typeof s === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(s); }
  function commas(n) { return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }
  function md(ds) { var p = ds.split('-'); return parseInt(p[1], 10) + '/' + parseInt(p[2], 10); }

  function addDays(dateStr, n) {
    var p = dateStr.split('-').map(Number);
    var d = new Date(Date.UTC(p[0], p[1] - 1, p[2] + n));
    return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate());
  }
  function daysBetween(a, b) { // b - a (日数)
    var pa = a.split('-').map(Number), pb = b.split('-').map(Number);
    return Math.round((Date.UTC(pb[0], pb[1] - 1, pb[2]) - Date.UTC(pa[0], pa[1] - 1, pa[2])) / 86400000);
  }

  function fail(code, message) {
    var e = new Error(message || code);
    e.code = code;
    return e;
  }

  // ---------- レコードの型を整える ----------
  function normObs(r) {
    var o = { date: toStr(r.date), wake_time: toStr(r.wake_time), bed_time: toStr(r.bed_time) };
    for (var k in OBS_SCALES) o[k] = toInt(r[k]);
    MED_FIELDS.forEach(function (f) { o[f] = toStr(r[f]); });
    o.prn = toInt(r.prn);
    o.prn_times = toStr(r.prn_times);
    for (var s in OBS_SETS) o[s] = toStr(r[s]);
    for (var t in OBS_TEXTS) o[t] = toStr(r[t]);
    o.recorded_by = toStr(r.recorded_by);
    o.updated_at = toStr(r.updated_at);
    return o;
  }
  function hasObs(o) {
    if (o.wake_time || o.bed_time || o.complaint || o.easy_times || o.activity || o.prn_times || o.prn !== null) return true;
    for (var t in OBS_TEXTS) if (o[t]) return true;
    for (var k in OBS_SCALES) if (o[k] !== null) return true;
    for (var i = 0; i < MED_FIELDS.length; i++) if (o[MED_FIELDS[i]]) return true;
    return false;
  }
  function normHealth(r) {
    return {
      date: toStr(r.date), sleep_min: toInt(r.sleep_min), inbed_min: toInt(r.inbed_min), awakenings: toInt(r.awakenings),
      deep_min: toInt(r.deep_min), rem_min: toInt(r.rem_min), bed_start: toStr(r.bed_start) || null, bed_end: toStr(r.bed_end) || null,
      nap_min: toInt(r.nap_min), steps: toInt(r.steps), steadiness: toStr(r.steadiness) || null, walking_speed: toNum(r.walking_speed),
      walk_asym: toNum(r.walk_asym), double_support: toNum(r.double_support), step_length: toNum(r.step_length),
      metric_series: parseSeries(r.metric_series), // 1 日の中の時刻ごとの値(歩き方・心拍)
      resting_hr: toNum(r.resting_hr), hrv: toNum(r.hrv), move_score: toNum(r.move_score), source: toStr(r.source), updated_at: toStr(r.updated_at)
    };
  }
  function normMemo(r) {
    return { id: toStr(r.id), date: toStr(r.date), ts: toStr(r.ts), text: toStr(r.text), deleted: truthy(r.deleted) ? 1 : 0, created_at: toStr(r.created_at) };
  }
  function normReaction(r) {
    return { id: toStr(r.id), date: toStr(r.date), from_name: toStr(r.from_name), type: toStr(r.type), label: toStr(r.label), image: toStr(r.image),
      message: toStr(r.message), seen: truthy(r.seen) ? 1 : 0, created_at: toStr(r.created_at) };
  }
  function normImageMeta(r) {
    return { id: toStr(r.id), name: toStr(r.name), mime: toStr(r.mime), w: toInt(r.w), h: toInt(r.h),
      created_at: toStr(r.created_at), deleted: truthy(r.deleted) ? 1 : 0 };
  }
  function normWeather(r) {
    var hourly = null;
    if (!isBlank(r.hourly)) { try { var o = JSON.parse(String(r.hourly)); if (o && typeof o === 'object' && !Array.isArray(o)) hourly = o; } catch (e) { hourly = null; } }
    return {
      date: toStr(r.date), place: toStr(r.place), p_mean: toNum(r.p_mean), p_min: toNum(r.p_min), p_max: toNum(r.p_max), p_drop: toNum(r.p_drop),
      t_max: toNum(r.t_max), t_min: toNum(r.t_min), t_mean: toNum(r.t_mean), humidity: toNum(r.humidity), precip: toNum(r.precip), wcode: toInt(r.wcode),
      hourly: hourly, final: truthy(r.final) ? 1 : 0, updated_at: toStr(r.updated_at)
    };
  }

  // ---------- データ取得ヘルパー ----------
  function getSettings(store) {
    var out = {};
    for (var k in DEFAULT_SETTINGS) out[k] = DEFAULT_SETTINGS[k];
    store.all('settings').forEach(function (r) { if (!isBlank(r.key)) out[toStr(r.key)] = toStr(r.value); });
    return out;
  }
  function patientSettings(s) {
    var out = {};
    PATIENT_SETTINGS.forEach(function (k) { out[k] = s[k] === undefined ? '' : s[k]; });
    return out;
  }
  function settingsFor(device, store) {
    var s = getSettings(store);
    return device.role === 'supporter' ? s : patientSettings(s);
  }
  function setSetting(store, key, value) {
    var rows = store.all('settings');
    for (var i = 0; i < rows.length; i++) {
      if (toStr(rows[i].key) === key) {
        if (toStr(rows[i].value) !== value) store.update('settings', 'key', key, { value: value });
        return;
      }
    }
    store.insert('settings', { key: key, value: value });
  }
  function obsBetween(store, from, to) {
    return store.all('observe').map(normObs).filter(function (r) { return r.date >= from && r.date <= to; })
      .sort(function (a, b) { return a.date < b.date ? -1 : 1; });
  }
  function healthBetween(store, from, to) {
    return store.all('health_daily').map(normHealth).filter(function (r) { return r.date >= from && r.date <= to; });
  }
  // 起きてきた時刻・布団に入った時刻を入れていない日に、代わりに使う iPhone の睡眠の時刻。
  // wake = その日の朝の眠りの終わり(その日の分の bed_end)、bed = その日の夜の眠り始め(次の日の分の bed_start)
  function sleepTimes(store, from, to) {
    var by = {};
    healthBetween(store, from, addDays(to, 1)).forEach(function (h) { by[h.date] = h; });
    var out = {};
    for (var d = from; d <= to; d = addDays(d, 1)) {
      var w = by[d] && isHm(by[d].bed_end) ? by[d].bed_end : '';
      var nx = by[addDays(d, 1)];
      var b = nx && isHm(nx.bed_start) ? nx.bed_start : '';
      if (w || b) out[d] = { wake: w, bed: b };
    }
    return out;
  }
  function memosBetween(store, from, to) {
    return store.all('memo').map(normMemo).filter(function (r) { return !r.deleted && r.date >= from && r.date <= to; })
      .sort(function (a, b) { return a.ts < b.ts ? -1 : 1; });
  }
  // 天気と気圧。いまの場所の分だけ。p_diff = 前の日の平均気圧との差(前の日の分があれば)
  function weatherBetween(store, from, to, place) {
    if (!place) return [];
    var by = {};
    store.all('weather').map(normWeather).forEach(function (w) { if (w.place === place && isDateStr(w.date)) by[w.date] = w; });
    return Object.keys(by).sort().filter(function (d) { return d >= from && d <= to; }).map(function (d) {
      var w = by[d], prev = by[addDays(d, -1)];
      w.p_diff = prev && prev.p_mean !== null && w.p_mean !== null ? Math.round((w.p_mean - prev.p_mean) * 10) / 10 : null;
      delete w.place;
      return w;
    });
  }
  // 天気を取りに行く必要がある、いちばん古い日('' = いらない)。記録の開始日の前の日(前日比のため)からきょうまで、
  // まだ無い日・場所が変わった日・その日の分がそろっていない日。きょうの分は 1 時間たったら取り直す
  var WEATHER_BACK = 90; // 天気のサービスが返せるのは、だいたい 3 か月前まで
  function weatherNeed(store, s, env) {
    if (!s.weather_place) return '';
    var today = env.today();
    var sd = startDate(s);
    var from = sd ? addDays(sd, -1) : addDays(today, -28);
    if (from < addDays(today, -WEATHER_BACK)) from = addDays(today, -WEATHER_BACK);
    var by = {};
    store.all('weather').map(normWeather).forEach(function (w) { by[w.date] = w; });
    var now = Date.parse(env.now());
    for (var d = from; d <= today; d = addDays(d, 1)) {
      var w = by[d];
      if (!w || w.place !== s.weather_place) return d;
      if (!w.final && (d < today || isNaN(Date.parse(w.updated_at)) || now - Date.parse(w.updated_at) > 3600000)) return d;
    }
    return '';
  }
  function imageMeta(store) {
    var rows = store.head ? store.head('image', IMAGE_META_COLS) : store.all('image');
    return rows.map(normImageMeta).filter(function (r) { return r.id && !r.deleted; });
  }

  // ---------- StrivePD のスクショ ----------
  var STRIVE_FULL = 7;        // 1 週間分 = 「日」の画面(月〜日)7 枚。そろったら送り終わり(「週」の画面は要らない。送られたら残すが数えない)
  var STRIVE_WEEK_MAX = 48;   // 1 週間に入れられる枚数(本人が一度に送れる 24 枚 + 足した分や選びまちがいの分)
  var STRIVE_MAX = 600;       // 全部で入れられる枚数(古い週は記録する人が消せる)
  var STRIVE_BACK = 8;        // あとから足せるのは、送ってもらう週を入れて 8 週間前まで
  var STRIVE_STAMP_KEEP = 200; // スタンプの控えを残す週の数
  var REF_WEEK_MAX = 48, REF_MAX = 400; // 比較用の枚数の上限(1 週間 / 全部)
  function normRef(r) {
    return { id: toStr(r.id), week: toStr(r.week), name: toStr(r.name), mime: toStr(r.mime), w: toInt(r.w), h: toInt(r.h),
      by: toStr(r.by), owner: toStr(r.owner), created_at: toStr(r.created_at), deleted: truthy(r.deleted) ? 1 : 0 };
  }
  function refMeta(store) {
    var rows = store.head ? store.head('strive_ref', REF_META_COLS) : store.all('strive_ref');
    return rows.map(normRef).filter(function (r) { return r.id && !r.deleted; });
  }
  // 送られてきた画像のデータ(data URL)を確かめて、セルに分けた行の部分を返す
  function shotCells(data) {
    var m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+\/]+=*)$/.exec(toStr(data));
    if (!m) throw fail('bad_request', '画像の形式が読めません(PNG・JPEG・WebP)');
    var b64 = m[2];
    if (b64.length > IMAGE_PARTS * IMAGE_CHUNK) throw fail('too_large', '画像が大きすぎます');
    var cells = { mime: m[1] };
    for (var i = 0; i < IMAGE_PARTS; i++) {
      var c = b64.slice(i * IMAGE_CHUNK, (i + 1) * IMAGE_CHUNK);
      cells['d' + i] = c ? '~' + c : '';
    }
    return cells;
  }
  // 元のファイルの指紋を確かめる。同じ画像が、いま残っている本人の分か比較用にあれば止める。指紋がなければ確かめない('' を返す)
  var KIND_NAME = { patient: '本人の StrivePD', ref: '比較用(記録する人)の StrivePD' };
  function checkShotHash(store, hash, kind) {
    hash = toStr(hash).toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(hash)) return '';
    var rows = store.all('shot_hash').filter(function (r) { return toStr(r.hash) === hash; });
    if (!rows.length) return hash;
    var live = {};
    striveMeta(store).forEach(function (r) { live['patient:' + r.id] = 1; });
    refMeta(store).forEach(function (r) { live['ref:' + r.id] = 1; });
    for (var i = 0; i < rows.length; i++) {
      var k = toStr(rows[i].kind);
      if (!live[k + ':' + toStr(rows[i].id)]) continue; // 消した画像の指紋は気にしない
      if (k === kind) throw fail('duplicate', '同じ画像がもう入っています');
      throw fail('mixed', 'この画像は' + (KIND_NAME[k] || k) + ' に入っています。' + KIND_NAME[kind] + ' には入れられません');
    }
    return hash;
  }
  function weekStart(ds) { return addDays(ds, -((dowOf(ds) + 6) % 7)); } // その日を含む週(月〜日)の月曜日
  // 画面の文字から読んだ日付(skind / sdate / sto)を確かめる。おかしければ null(日付なしとして扱う)
  var SHOT_PAST = 400; // 読んだ日付として受け付けるのは、きょうから 400 日前まで
  function shotMon(v) { var n = toInt(v); return n === null || n < -1 || n > 1440 ? null : n; } // モニタリング時間(分)。-1 = 読めなかった
  function shotDateFrom(q, today) {
    var k = toStr(q && q.skind), a = toStr(q && q.sdate), b = toStr(q && q.sto) || a;
    if (!isDateStr(a) || !isDateStr(b) || b < a) return null;
    if (a > addDays(today, 1) || a < addDays(today, -SHOT_PAST)) return null;
    if (k === 'day') return { skind: 'day', sdate: a, sto: a, smon: shotMon(q.smon) };
    if (k === 'week' && dowOf(a) === 1 && b === addDays(a, 6)) return { skind: 'week', sdate: a, sto: b, smon: null };
    if ((k === 'week' || k === 'range') && daysBetween(a, b) <= 100) return { skind: 'range', sdate: a, sto: b, smon: null };
    return null;
  }
  // 画像の id → 写っている日付(後から書いたものが勝つ)
  function shotInfo(store, kind) {
    var map = {};
    store.all('shot_date').forEach(function (r) {
      if (toStr(r.kind) !== kind || !toStr(r.id)) return;
      map[toStr(r.id)] = { sdate: toStr(r.sdate), sto: toStr(r.sto), skind: toStr(r.skind), smon: shotMon(r.smon) };
    });
    return map;
  }
  // 日付を付ける。同じ日の「日」の画面が 2 枚以上ある時は、モニタリング時間の長い方(同じなら新しい方)を adopt(採用)にする
  function withInfo(items, info) {
    var best = {};
    items.forEach(function (r) {
      var i = info[r.id] || {};
      r.sdate = i.sdate || ''; r.sto = i.sto || ''; r.skind = i.skind || ''; r.smon = i.smon === undefined ? null : i.smon;
      if (r.skind !== 'day') return;
      var b = best[r.sdate], m = r.smon === null ? -1 : r.smon, bm = b ? (b.smon === null ? -1 : b.smon) : -2;
      if (!b || m > bm || (m === bm && r.created_at >= b.created_at)) best[r.sdate] = r; // 同じなら後から入れた方
    });
    items.forEach(function (r) { r.adopt = r.skind !== 'day' || best[r.sdate] === r ? 1 : 0; });
    return items;
  }
  function putShotDate(store, env, kind, id, d, by) {
    var row = { id: id, kind: kind, sdate: d ? d.sdate : '', sto: d ? d.sto : '', skind: d ? d.skind : '', smon: d && d.smon !== null && d.smon !== undefined ? d.smon : '', by: by, updated_at: env.now() };
    if (findOne(store.all('shot_date'), 'id', id)) store.update('shot_date', 'id', id, row); else store.insert('shot_date', row);
  }
  // その週の「そろった画面の数」: 日の画面は日付ごとに 1 つ(同じ日を撮り直しても 1 つ)、日付の分からない画像は 1 枚ずつ。7 でそろう(週の画面は数えない)
  function weekCover(items, info, week) {
    var days = {}, wk = false, unknown = 0;
    items.forEach(function (r) {
      if (r.week !== week) return;
      var i = info[r.id];
      if (!i || !i.skind) { unknown++; return; }
      if (i.skind === 'day' && i.sdate >= week && i.sdate <= addDays(week, 6)) days[i.sdate] = 1;
      else if (i.skind === 'week' && i.sdate === week) wk = true;
    });
    var d = Object.keys(days).sort();
    return { days: d, week: wk, unknown: unknown, slots: d.length + unknown };
  }
  function normStrive(r) {
    return { id: toStr(r.id), week: toStr(r.week), name: toStr(r.name), mime: toStr(r.mime), w: toInt(r.w), h: toInt(r.h),
      by: toStr(r.by), created_at: toStr(r.created_at), deleted: truthy(r.deleted) ? 1 : 0 };
  }
  function striveMeta(store) {
    var rows = store.head ? store.head('strive', STRIVE_META_COLS) : store.all('strive');
    return rows.map(normStrive).filter(function (r) { return r.id && !r.deleted; });
  }
  function dowOf(ds) { var p = ds.split('-').map(Number); return new Date(Date.UTC(p[0], p[1] - 1, p[2])).getUTCDay(); }
  // 送ってもらう週: きょうまでで、いちばん近い日曜日に終わる 1 週間(月曜〜日曜)。値はその月曜日。
  // 日曜日ならその日までの週、月曜〜土曜なら前の週
  function striveWeek(today) { return addDays(today, -dowOf(today) - 6); }
  // あとから足せる週か(月曜日で、送ってもらう週から STRIVE_BACK 週間前まで)
  function striveWeekOk(week, target) {
    return isDateStr(week) && dowOf(week) === 1 && week <= target && week >= addDays(target, -7 * (STRIVE_BACK - 1));
  }
  // 週ごとに順番に選ぶ(1 週ずつずれる)。list が空なら null
  function weekPick(list, week) {
    if (!list || !list.length) return null;
    var n = Math.floor(daysBetween('2026-01-05', week) / 7);
    return list[((n % list.length) + list.length) % list.length];
  }
  function msgLines(v) { return toStr(v).split(/\r?\n/).map(function (x) { return x.trim(); }).filter(function (x) { return x; }); }
  function stampsOf(s) { try { var o = s.strive_stamps ? JSON.parse(s.strive_stamps) : null; return o && typeof o === 'object' && !Array.isArray(o) ? o : {}; } catch (e) { return {}; } }
  // 案内を出すか: 「出す」の設定で、まだ送り終わっていない週の、日曜日か「きょう出す」を押した日
  // weeks_n = これまでに本人が届けてくれた週の数(本人のスタンプ帳の数。送ってもらう週は、送り終わってから数える。記録する人が足しただけの週は数えない)
  // ask_msg = その週のお願いのことば、from = 記録する人の名前、stamp = その週に届けたお礼のスタンプ
  function striveStatus(store, s, env) {
    var today = env.today(), week = striveWeek(today);
    var on = s.strive_on === '1';
    var base = { on: on, week: week, to: addDays(week, 6), full: STRIVE_FULL, sunday: dowOf(today) === 0, asked: s.strive_ask === today, back: STRIVE_BACK };
    var done = isDateStr(s.strive_done_week) && s.strive_done_week >= week;
    var stamps = stampsOf(s), seen = {}, count = 0, meta = striveMeta(store);
    meta.forEach(function (r) { if (r.week === week) count++; if (r.by === 'patient') seen[r.week] = 1; });
    Object.keys(stamps).forEach(function (w) { seen[w] = 1; });
    base.count = count; base.done = done;
    base.cover = weekCover(meta, shotInfo(store, 'patient'), week); // 送ってもらう週の、そろった画面(月〜日と週)
    base.show = on && !done && (base.sunday || base.asked);
    base.weeks_n = Object.keys(seen).filter(function (w) { return w < week || (w === week && (done || stamps[w])); }).length;
    base.ask_msg = weekPick(msgLines(s.strive_ask_msg), week) || '';
    base.from = supporterName(store, s);
    base.stamp = stamps[week] || null;
    // アップ画面: screen_before = きょうの案内に出す画面、screen_after = 送り終わったあとの画面(送り終わった週は、その時の組み合わせ)
    base.screen_before = null; base.screen_after = null;
    var sp = screenPick(s, today);
    if (sp) {
      base.screen_no = sp.no; base.screen_how = sp.how;
      base.screen_before = screenPart(sp.set.before);
      var after = sp.set.after, ano = sp.no, ds = doneScreenOf(s);
      if (done && ds.week === week) {
        var list = screensOf(s);
        for (var i = 0; i < list.length; i++) if (list[i].id === ds.id) { after = list[i].after; ano = i + 1; }
      }
      base.screen_after = screenPart(after); base.screen_after_no = ano;
    }
    return base;
  }
  // ---------- StrivePD のアップ画面(アップ前・アップ後の画像とことばの組み合わせ) ----------
  var SCREEN_MAX = 20, SCREEN_IMGS = 4, SCREEN_DAYS_MAX = 500;
  // 1 つの画面(画像は 4 つまで: 登録した画像 u:… ・ 内蔵の画像の名前 ・ 絵文字。ことばは 200 文字まで)
  function screenPart(p) {
    p = p && typeof p === 'object' ? p : {};
    var imgs = (Array.isArray(p.images) ? p.images : []).map(function (x) { return toStr(x).trim(); })
      .filter(function (x) { return x && x.length <= 300 && !/^data:/i.test(x) && !/[<>"]/.test(x); }).slice(0, SCREEN_IMGS);
    return { images: imgs, message: toStr(p.message).replace(/\r\n?/g, '\n').trim().slice(0, 200) };
  }
  function screensOf(s) {
    try { var a = s.strive_screens ? JSON.parse(s.strive_screens) : []; return Array.isArray(a) ? a.filter(function (x) { return x && /^s[a-z0-9]{1,15}$/.test(toStr(x.id)); }) : []; } catch (e) { return []; }
  }
  function screenDaysOf(s) { try { var o = s.strive_screen_days ? JSON.parse(s.strive_screen_days) : null; return o && typeof o === 'object' && !Array.isArray(o) ? o : {}; } catch (e) { return {}; } }
  function doneScreenOf(s) { try { var o = s.strive_done_screen ? JSON.parse(s.strive_done_screen) : null; return o && typeof o === 'object' ? o : {}; } catch (e) { return {}; } }
  /* screen-pick:start — 指定のない週の組み合わせ。n 週で全部が 1 回ずつ出て、順番はランダム(週の番号から決まる)。
   * 続けて同じにならないようにする。記録する人の画面(app.js)にも同じ計算があり、dev/test-api.js で同じ結果か確かめている */
  function screenRng(seed) {
    var x = (seed ^ 0x9e3779b9) >>> 0;
    if (!x) x = 1;
    return function () { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 4294967296; };
  }
  function screenBag(cycle, n) {
    var r = screenRng(cycle * 7919 + n * 104729 + 12345), a = [];
    for (var i = 0; i < n; i++) a.push(i);
    for (var j = n - 1; j > 0; j--) { var k = Math.floor(r() * (j + 1)); var t = a[j]; a[j] = a[k]; a[k] = t; }
    return a;
  }
  function screenWeekIndex(week, n) {
    if (n <= 1) return 0;
    var p = week.split('-').map(Number);
    var w = Math.floor(Math.round((Date.UTC(p[0], p[1] - 1, p[2]) - Date.UTC(2026, 0, 5)) / 86400000) / 7);
    if (n === 2) return ((w % 2) + 2) % 2;
    var k = ((w % n) + n) % n, c = (w - k) / n;
    var a = screenBag(c, n);
    if (a[0] === screenBag(c - 1, n)[n - 1]) { var t = a[0]; a[0] = a[1]; a[1] = t; }
    return a[k];
  }
  /* screen-pick:end */
  // その日に出す組み合わせ: カレンダーの指定があればそれ、なければ送ってもらう週(日曜日に切り替わる)ごとのランダム
  function screenPick(s, day) {
    var list = screensOf(s);
    if (!list.length) return null;
    var id = screenDaysOf(s)[day];
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return { set: list[i], no: i + 1, how: 'day' };
    var idx = screenWeekIndex(striveWeek(day), list.length);
    return { set: list[idx], no: idx + 1, how: 'week' };
  }
  // お礼のスタンプの設定(JSON)を確かめて整える。空なら ''。
  // { list: [{ type, label, image }], message } の形にする(前の版の 1 つだけの形 { type, label, image, message } も受け取る)
  var THANKS_MAX = 8;
  function thanksJson(v) {
    var t = v;
    if (typeof t === 'string') {
      if (!t.trim()) return '';
      try { t = JSON.parse(t); } catch (e) { throw fail('bad_request', 'お礼のスタンプの設定が読めません'); }
    }
    if (!t || typeof t !== 'object') throw fail('bad_request', 'お礼のスタンプの種類が不正です');
    var src = Array.isArray(t.list) ? t.list : [t];
    var seen = {}, list = [];
    src.forEach(function (x) {
      if (!x || typeof x !== 'object' || !isReactionType(x.type)) throw fail('bad_request', 'お礼のスタンプの種類が不正です');
      if (seen[x.type] || list.length >= THANKS_MAX) return;
      seen[x.type] = 1;
      list.push({ type: String(x.type), label: toStr(x.label).trim().slice(0, 30), image: toStr(x.image).slice(0, 300) });
    });
    if (!list.length) return '';
    return JSON.stringify({ list: list, message: msgLines(t.message).map(function (x) { return x.slice(0, 120); }).slice(0, 12).join('\n') });
  }
  function thanksOf(s) {
    try {
      var t = s.strive_thanks ? JSON.parse(s.strive_thanks) : null;
      if (!t || typeof t !== 'object') return null;
      var list = (Array.isArray(t.list) ? t.list : [t]).filter(function (x) { return x && isReactionType(x.type); });
      return list.length ? { list: list, message: toStr(t.message) } : null;
    } catch (e) { return null; }
  }
  // お礼のスタンプを届ける人の名前: 設定の「記録する人の名前」、なければ最後にログインした記録する人
  function supporterName(store, s) {
    var n = toStr(s.supporter_name).trim();
    if (n) return n;
    var ds = store.all('devices').filter(function (d) { return toStr(d.role) === 'supporter' && toStr(d.name).trim(); })
      .sort(function (a, b) { return toStr(a.created_at) < toStr(b.created_at) ? 1 : -1; });
    return ds.length ? toStr(ds[0].name).trim() : '家族';
  }
  // 送り終わった印を付ける(送ってもらう週の時)。本人が送り終えた時は、お礼のスタンプを「ひとこと」として届け、
  // スタンプ帳の控え(strive_stamps)に残す。スタンプとことばは週ごとに順番に選ぶ
  // (絵とことばは、いまの「ひとことの種類」にあればそれを、なければ選んだ時の控えを使う)
  function finishStrive(store, s, env, device, week, isTarget) {
    if (isTarget) {
      setSetting(store, 'strive_done_week', week); s.strive_done_week = week;
      var sp = screenPick(s, env.today()); // アップ後の画面は、送り終えた時に出ていた組み合わせのままにする
      if (sp) { s.strive_done_screen = JSON.stringify({ week: week, id: sp.set.id }); setSetting(store, 'strive_done_screen', s.strive_done_screen); }
    }
    var t = thanksOf(s);
    if (!t || device.role !== 'patient') return null;
    var stamps = stampsOf(s);
    if (stamps[week]) return null; // その週のお礼はもう届けた
    var pick = weekPick(t.list, week);
    var label = toStr(pick.label), image = toStr(pick.image);
    try {
      var cfg = s.image_config ? JSON.parse(s.image_config) : null;
      var cur = cfg && Array.isArray(cfg.reactions) ? findOne(cfg.reactions, 'id', pick.type) : null;
      if (cur) { label = toStr(cur.label) || label; image = toStr(cur.image); }
    } catch (e) { /* 控えを使う */ }
    var message = (weekPick(msgLines(t.message), week) || '').slice(0, 200);
    var row = { id: env.uuid(), date: env.today(), from_name: supporterName(store, s), type: pick.type, message: message,
      seen: 0, created_at: env.now(), label: label.slice(0, 30), image: image.slice(0, 300) };
    store.insert('reaction', row);
    stamps[week] = { type: row.type, label: row.label, image: row.image, message: message, from: row.from_name, at: row.created_at };
    var keys = Object.keys(stamps).sort();
    while (keys.length > STRIVE_STAMP_KEEP) delete stamps[keys.shift()];
    s.strive_stamps = JSON.stringify(stamps);
    setSetting(store, 'strive_stamps', s.strive_stamps);
    return normReaction(row);
  }
  function startDate(s) { return isDateStr(s.start_date) ? s.start_date : ''; }
  // 自動送信の「区切り」: 午前4時を日の境目にし、1日2回なら 4時〜16時 と 16時〜翌4時 に分ける
  function slotKey(ms, perDay) {
    var d = new Date(ms - 4 * 3600000);
    var key = d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
    return perDay === 2 ? key + (d.getHours() < 12 ? 'A' : 'B') : key;
  }
  function findOne(list, field, value) {
    for (var i = 0; i < list.length; i++) if (list[i][field] === value) return list[i];
    return null;
  }

  // ---------- 認証 ----------
  function authenticate(req, store, env) {
    if (!req.token) throw fail('unauthorized', 'ログインが必要です');
    var hash = env.sha256(String(req.token).trim());
    var devices = store.all('devices');
    var d = null;
    for (var i = 0; i < devices.length; i++) if (toStr(devices[i].token_hash) === hash) { d = devices[i]; break; }
    if (!d) throw fail('unauthorized', 'ログイン情報が無効です。もう一度ログインしてください(ショートカットの場合は連携キーを確かめてください)');
    return { id: toStr(d.id), role: toStr(d.role), name: toStr(d.name) };
  }

  // ---------- ヘルスケアの値の集計 ----------
  // ショートカットの日付("2026-11-03 23:12" など、タイムゾーンなし)は日本時間として読む
  function parseWhen(s) {
    if (s instanceof Date) return s.getTime();
    if (typeof s === 'number') return s;
    if (!s) return NaN;
    var t = String(s).trim();
    // 「2026-11-14 23:05」「2026/11/14 23:05」「2026年11月14日土 23:05:00 +0900」「2026/11/14 午後11:05」などを、
    // その土地の時刻として読む(曜日や +0900 は読み飛ばす)
    var m = t.match(/^(\d{4})\D(\d{1,2})\D(\d{1,2})\D*?(午前|午後|AM|PM)?\s*(?:(\d{1,2}):(\d{2})(?::(\d{2}))?)?\s*(午前|午後|AM|PM)?(?:\s*[+-]\d{2}:?\d{2})?$/i);
    if (m) {
      var h = m[5] ? +m[5] : 0;
      var ap = String(m[4] || m[8] || '').toUpperCase();
      if ((ap === '午後' || ap === 'PM') && h < 12) h += 12;
      if ((ap === '午前' || ap === 'AM') && h === 12) h = 0;
      return new Date(+m[1], +m[2] - 1, +m[3], h, m[6] ? +m[6] : 0, m[7] ? +m[7] : 0).getTime();
    }
    return Date.parse(t);
  }
  function ymdOf(ms) { var d = new Date(ms); return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }
  function hm(ms) { var d = new Date(ms); return pad2(d.getHours()) + ':' + pad2(d.getMinutes()); }
  function sleepCategory(v) {
    if (v === null || v === undefined) return 'core';
    if (typeof v === 'number') return ['inbed', 'core', 'awake', 'core', 'deep', 'rem'][v] || 'core';
    var s = String(v).toLowerCase();
    if (/^\d+$/.test(s)) return sleepCategory(parseInt(s, 10));
    // iOS の版や言語で言葉が変わるので、ベッド内(就寝・就床)と起きている(覚醒・目が覚めた)は広めに拾う
    if (s.indexOf('bed') >= 0 || s.indexOf('ベッド') >= 0 || s.indexOf('就床') >= 0 || s.indexOf('就寝') >= 0) return 'inbed';
    if (s.indexOf('awake') >= 0 || s.indexOf('覚') >= 0 || s.indexOf('目覚') >= 0 || s.indexOf('起き') >= 0) return 'awake';
    if (s.indexOf('deep') >= 0 || s.indexOf('深') >= 0) return 'deep';
    if (s.indexOf('rem') >= 0 || s.indexOf('レム') >= 0) return 'rem';
    return 'core';
  }
  // 区間 [[開始,終了], ...] を重なりのない形にまとめる(iPhone と Watch の記録が重なっても二重に数えない)
  function union(list) {
    var a = list.slice().sort(function (x, y) { return x[0] - y[0]; });
    var out = [];
    a.forEach(function (iv) {
      var last = out[out.length - 1];
      if (last && iv[0] <= last[1]) { if (iv[1] > last[1]) last[1] = iv[1]; }
      else out.push([iv[0], iv[1]]);
    });
    return out;
  }
  function spanMin(list) { return list.reduce(function (a, iv) { return a + (iv[1] - iv[0]); }, 0) / 60000; }
  function clip(list, s, e) {
    return list.map(function (iv) { return [Math.max(iv[0], s), Math.min(iv[1], e)]; }).filter(function (iv) { return iv[1] > iv[0]; });
  }
  // 2 時間より長く空いたら別の眠り(昼寝など)とする
  function splitSessions(merged) {
    var out = [], cur = [];
    merged.forEach(function (iv) {
      if (cur.length && iv[0] - cur[cur.length - 1][1] > 2 * 3600000) { out.push(cur); cur = []; }
      cur.push(iv);
    });
    if (cur.length) out.push(cur);
    return out;
  }
  function longest(sessions) {
    var best = sessions[0];
    sessions.forEach(function (s) { if (spanMin(s) > spanMin(best)) best = s; });
    return best;
  }
  // 眠りの記録を「どの日の朝の眠りか」に分ける。ひと続きの眠り(2 時間より長く空いたら別)ごとに、
  // 目が覚めた時刻で日を決める(18 時より前に目が覚めたらその日、18 時より後ならあくる日の分)。
  // 体調が悪くて夕方から朝まで眠った日も、18 時で切れずに 1 晩として数える
  function nightsOf(samples) {
    function dayOf(ms) { return ymdOf(ms + 6 * 3600000); }
    var asleep = samples.filter(function (s) { return s.cat === 'core' || s.cat === 'deep' || s.cat === 'rem'; });
    var sessions = splitSessions(union(asleep.map(function (s) { return [s.start, s.end]; }))).map(function (ss) {
      var end = ss[ss.length - 1][1];
      return { start: ss[0][0], end: end, day: dayOf(end) };
    });
    var nights = {};
    samples.forEach(function (s) {
      // いちばん重なる眠りの日に入れる(ベッド内・覚醒の記録は、2 時間以内の近い眠りに)。近くに眠りがなければ、終わった時刻で決める
      var best = null, score = -2 * 3600000;
      sessions.forEach(function (ss) {
        var ov = Math.min(s.end, ss.end) - Math.max(s.start, ss.start); // 重なった長さ(離れていればマイナス = 離れた長さ)
        if (ov >= score && (!best || ov > score)) { best = ss; score = ov; }
      });
      var d = best ? best.day : dayOf(s.end);
      if (!nights[d]) nights[d] = [];
      nights[d].push(s);
    });
    return nights;
  }
  // 1 晩分の眠りをまとめる。いちばん長い眠りを「夜の眠り」、残りを昼寝などとする
  function summarizeNight(samples) {
    function pick(cats) {
      return union(samples.filter(function (s) { return cats.indexOf(s.cat) >= 0; }).map(function (s) { return [s.start, s.end]; }));
    }
    var asleep = pick(['core', 'deep', 'rem']);
    var inbed = pick(['inbed']);
    var out = {};
    SLEEP_FIELDS.forEach(function (f) { out[f] = null; });
    if (!asleep.length) {
      if (!inbed.length) return null;
      var ib = longest(splitSessions(inbed));
      out.inbed_min = Math.round(spanMin(ib));
      out.bed_start = hm(ib[0][0]);
      out.bed_end = hm(ib[ib.length - 1][1]);
      return out;
    }
    var main = longest(splitSessions(asleep));
    var ms = main[0][0], me = main[main.length - 1][1];
    out.sleep_min = Math.round(spanMin(main));
    out.nap_min = Math.round(spanMin(asleep) - spanMin(main));
    var aw = 0;
    for (var i = 1; i < main.length; i++) if (main[i][0] - main[i - 1][1] >= 5 * 60000) aw++; // 5 分以上目が覚めた回数
    out.awakenings = aw;
    var deep = pick(['deep']), rem = pick(['rem']);
    if (deep.length || rem.length) {
      out.deep_min = Math.round(spanMin(clip(deep, ms, me)));
      out.rem_min = Math.round(spanMin(clip(rem, ms, me)));
    }
    var ibc = clip(inbed, ms - 2 * 3600000, me + 2 * 3600000);
    out.inbed_min = Math.round(ibc.length ? spanMin(union(ibc.concat([[ms, me]]))) : (me - ms) / 60000);
    out.bed_start = hm(ms);
    out.bed_end = hm(me);
    return out;
  }
  // "開始|終了|値" を 1 行ずつ書いたテキスト(ショートカットで作りやすい)を配列へ
  function splitLines(text) {
    if (isBlank(text)) return [];
    // 区切りは半角の | かタブ。日本語キーボードで打ちやすい全角の ｜ も受け付ける
    return String(text).split(/\r?\n/).map(function (line) { return line.trim().split(/\s*[|\t｜]\s*/); })
      .filter(function (parts) { return parts.length >= 2 && parts[0]; });
  }
  function isSleepType(t) { t = toStr(t).toLowerCase(); return t.indexOf('sleep') === 0 || t === '睡眠' || t === '睡眠分析'; }
  function isStepsType(t) { t = toStr(t).toLowerCase(); return t === 'steps' || t === '歩数'; }
  function sleepSamplesFrom(req) {
    var raw = (Array.isArray(req.samples) ? req.samples : []).filter(function (s) { return s && isSleepType(s.type); });
    splitLines(req.sleep_lines).forEach(function (p) { raw.push({ start: p[0], end: p[1], value: p.length > 2 ? p[2] : null }); });
    return raw.map(function (s) { return { start: parseWhen(s.start), end: parseWhen(s.end), cat: sleepCategory(s.value) }; })
      .filter(function (s) { return !isNaN(s.start) && !isNaN(s.end) && s.end > s.start && s.end - s.start < 24 * 3600000; });
  }
  // 歩数は日ごと(0 時区切り)に足す。ショートカットで「日ごとにグループ化」すれば 1 日 1 行で届く
  function stepsByDate(req) {
    var out = {};
    function add(when, value) {
      var t = parseWhen(when), v = toNum(value);
      if (isNaN(t) || v === null) return;
      var d = ymdOf(t);
      out[d] = (out[d] || 0) + v;
    }
    splitLines(req.steps_lines).forEach(function (p) { add(p[0], p[p.length - 1]); });
    (Array.isArray(req.samples) ? req.samples : []).forEach(function (s) { if (s && isStepsType(s.type)) add(s.start, s.value); });
    return out;
  }
  // ---------- 歩き方・心拍(metrics_lines) ----------
  // 1 行 = 「種類|開始日|値|単位」。種類の名前は日本語でも英語でも読む。同じ日の値は平均する
  var METRIC_NAMES = [
    ['hrv', ['心拍変動', 'variability', 'hrv']],
    ['resting_hr', ['安静時心拍', 'resting heart']],
    ['walk_asym', ['非対称', 'asymmetry']],
    ['double_support', ['両足', 'double support']],
    ['step_length', ['歩幅', 'step length']],
    ['steadiness', ['安定性', 'steadiness']],
    ['walking_speed', ['歩行速度', '歩く速さ', 'walking speed']]
  ];
  function metricOf(name) {
    var t = toStr(name).toLowerCase();
    for (var i = 0; i < METRIC_NAMES.length; i++) {
      for (var j = 0; j < METRIC_NAMES[i][1].length; j++) if (t.indexOf(METRIC_NAMES[i][1][j]) >= 0) return METRIC_NAMES[i][0];
    }
    return '';
  }
  // 戻り値: byDate { 日付: { 項目: 平均 } }、raw { 項目: 届いた数 }、series { 日付: { 項目: [[時刻, 値], ...] } }
  function metricsByDate(req) {
    var acc = {}; // 項目 → [{ d, v, unit }]
    splitLines(req.metrics_lines).forEach(function (parts) {
      var key = '', when = NaN, value = null, unit = '';
      parts.forEach(function (x) {
        if (!key && metricOf(x)) { key = metricOf(x); return; }
        if (isNaN(when) && /\d{4}\D\d{1,2}\D\d{1,2}/.test(x)) { var t = parseWhen(x); if (!isNaN(t)) { when = t; return; } }
        if (value === null && toNum(x) !== null) { value = toNum(x); unit += ' ' + String(x).replace(/[\d.,\s-]/g, ''); return; }
        unit += ' ' + x;
      });
      if (!key || isNaN(when) || value === null) return;
      if (!acc[key]) acc[key] = [];
      acc[key].push({ d: ymdOf(when), t: hm(when), v: value, unit: unit.toLowerCase() });
    });
    // 割合(%)の項目は、0〜1 で届く iPhone と 0〜100 で届く iPhone があるので、どちらかを見分けて % にそろえる。
    // 両足支持時間(だいたい 20〜40%)と歩行安定性で見分け、無ければその項目の値の大きさで決める
    function allSmall(key) { return acc[key].every(function (x) { return x.v <= 1; }); }
    var fraction = acc.double_support ? allSmall('double_support') : acc.steadiness ? allSmall('steadiness') : null;
    var out = {}, raw = {}, series = {};
    Object.keys(acc).forEach(function (key) {
      var list = acc[key];
      raw[key] = list.length;
      var unitText = list.map(function (x) { return x.unit; }).join(' ');
      var scale = 1;
      if (key === 'walk_asym' || key === 'double_support' || key === 'steadiness') {
        // 1 を超える値があれば 0〜100 で届いている。無ければ、両足支持時間などで見分けた方に合わせる(それも無ければ 0〜1)
        var frac = !allSmall(key) ? false : fraction !== null ? fraction : true;
        scale = frac ? 100 : 1;
      } else if (key === 'step_length') {
        scale = /cm/.test(unitText) ? 1 : /in/.test(unitText) ? 2.54 : list.every(function (x) { return x.v < 3; }) ? 100 : 1; // m → cm
      } else if (key === 'walking_speed') {
        scale = /m\/s|m\/秒/.test(unitText) ? 3.6 : /mi/.test(unitText) ? 1.609 : 1; // km/時にそろえる
      } else if (key === 'hrv') {
        scale = list.every(function (x) { return x.v < 1; }) ? 1000 : 1; // 秒 → ミリ秒
      }
      list.forEach(function (x) {
        if (!series[x.d]) series[x.d] = {};
        (series[x.d][key] = series[x.d][key] || []).push([x.t, metricRound(key, x.v * scale)]);
      });
    });
    // 日ごとの平均は、時刻ごとの値から出す
    Object.keys(series).forEach(function (d) {
      series[d] = mergeSeries(null, series[d]);
      out[d] = seriesAverages(series[d]);
    });
    return { byDate: out, raw: raw, series: series };
  }
  // 項目ごとの小数の桁(歩く速さ 0.01、左右差・両足支持 0.1、ほかは整数)
  function metricRound(key, v) {
    var digits = key === 'walking_speed' ? 100 : (key === 'walk_asym' || key === 'double_support') ? 10 : 1;
    return Math.round(v * digits) / digits;
  }
  // 1 日の「時刻ごとの値」{ 項目: [[時刻, 値], ...] } を合わせる。同じ時刻・同じ値は 1 つにし、時刻順に並べる
  // (送るたびに過去 2 日分が届くので、前に届いた分と重ねても増えないように)
  var SERIES_MAX = 300; // 1 日 1 項目あたりの上限(セルに入る大きさにするため)
  function mergeSeries(a, b) {
    var out = {};
    [a, b].forEach(function (src) {
      if (!src || typeof src !== 'object') return;
      Object.keys(src).forEach(function (k) {
        if (!Array.isArray(src[k])) return;
        if (!out[k]) out[k] = {};
        src[k].forEach(function (p) { if (Array.isArray(p) && typeof p[0] === 'string' && typeof p[1] === 'number') out[k][p[0] + '|' + p[1]] = p; });
      });
    });
    var res = {};
    Object.keys(out).sort().forEach(function (k) {
      res[k] = Object.keys(out[k]).map(function (x) { return out[k][x]; })
        .sort(function (p, q) { return p[0] < q[0] ? -1 : p[0] > q[0] ? 1 : p[1] - q[1]; }).slice(0, SERIES_MAX);
    });
    return res;
  }
  function seriesAverages(sr) {
    var out = {};
    Object.keys(sr).forEach(function (k) {
      if (!sr[k].length) return;
      out[k] = metricRound(k, sr[k].reduce(function (a, p) { return a + p[1]; }, 0) / sr[k].length);
    });
    return out;
  }
  function parseSeries(v) {
    if (isBlank(v)) return null;
    try { var o = JSON.parse(String(v)); return o && typeof o === 'object' && !Array.isArray(o) ? o : null; } catch (e) { return null; }
  }
  var METRIC_LABEL = { walking_speed: ['速さ', 'km/時'], step_length: ['歩幅', 'cm'], walk_asym: ['左右差', '%'], double_support: ['両足支持', '%'],
    steadiness: ['安定性', '%'], resting_hr: ['安静心拍', ''], hrv: ['心拍変動', 'ms'] };
  function describeMetrics(patches) {
    var ds = Object.keys(patches).sort();
    var parts = [];
    Object.keys(METRIC_LABEL).forEach(function (k) {
      var d = ds.filter(function (x) { return patches[x][k] !== undefined && patches[x][k] !== null; }).pop();
      if (d) parts.push(METRIC_LABEL[k][0] + ' ' + patches[d][k] + METRIC_LABEL[k][1]);
    });
    return parts.join('・');
  }

  function describeAll(patches) {
    var ds = Object.keys(patches).sort();
    var parts = [];
    var sd = ds.filter(function (d) { return patches[d].sleep_min !== null && patches[d].sleep_min !== undefined; }).pop();
    if (sd) {
      var p = patches[sd];
      parts.push(md(sd) + 'の眠り ' + Math.floor(p.sleep_min / 60) + '時間' + (p.sleep_min % 60) + '分' + (p.awakenings !== null && p.awakenings !== undefined ? '(目覚め ' + p.awakenings + '回)' : ''));
    }
    var std = ds.filter(function (d) { return patches[d].steps !== undefined; }).pop();
    if (std) parts.push(md(std) + 'の歩数 ' + commas(patches[std].steps) + '歩');
    var mt = describeMetrics(patches);
    if (mt) parts.push('歩き方・心拍 ' + mt);
    if (!parts.length && ds.length) parts.push(md(ds[ds.length - 1]) + 'の値 ' + Object.keys(patches[ds[ds.length - 1]]).length + '項目');
    return parts.length ? parts.join('、') : '数値なし';
  }

  // ---------- 各アクション ----------
  var actions = {};

  actions.ping = function (req, store, env) {
    return { ok: true, time: env.now(), version: VERSION };
  };

  actions.login = function (req, store, env) {
    if (!env.familyCode) throw fail('setup', 'サーバーの家族コードがまだ設定されていません(SETUP.md の 1-5)');
    if (String(req.code || '').trim() !== String(env.familyCode)) throw fail('bad_code', '家族コードが違います');
    var role = req.role === 'supporter' ? 'supporter' : 'patient';
    var token = env.randomToken();
    var now = env.now();
    var device = { id: env.uuid(), token_hash: env.sha256(token), role: role, name: toStr(req.name).slice(0, 30), created_at: now, last_seen: now };
    store.insert('devices', device);
    return { ok: true, token: token, role: role, name: device.name, settings: settingsFor(device, store) };
  };

  actions.me = function (req, store, env, device) {
    return { ok: true, role: device.role, name: device.name, settings: settingsFor(device, store) };
  };

  // 本人の画面(くまの部屋): まだ見ていないひとことと、画像の設定だけ
  actions.room = function (req, store, env, device) {
    var reactions = store.all('reaction').map(normReaction).filter(function (r) { return !r.seen; })
      .sort(function (a, b) { return a.created_at < b.created_at ? -1 : 1; }).slice(-5);
    var s = getSettings(store);
    return { ok: true, room: true, reactions: reactions, settings: patientSettings(s), images: imageMeta(store), strive: striveStatus(store, s, env) };
  };

  // 記録する人の画面: その日の観察・自動の値・メモ
  // 備考欄の書き方をそろえるため、ほかの日に書いた備考を、欄ごとに新しい順で 3 つまで渡す(同じ文は 1 つに)
  var NOTE_EXAMPLES = 3;
  function recentNotes(all, date, sd) {
    var rows = all.filter(function (r) { return r.date !== date && (!sd || r.date >= sd); })
      .sort(function (a, b) { return a.date < b.date ? 1 : -1; });
    var out = {};
    Object.keys(OBS_TEXTS).forEach(function (k) {
      var seen = {}, list = [];
      for (var i = 0; i < rows.length && list.length < NOTE_EXAMPLES; i++) {
        var t = toStr(rows[i][k]).trim();
        if (!t || seen[t]) continue;
        seen[t] = true;
        list.push({ date: rows[i].date, text: t.length > 120 ? t.slice(0, 120) + '…' : t });
      }
      out[k] = list;
    });
    return out;
  }

  // 「気になったこと」も、ほかの日のメモを新しい順に 3 つまで渡す
  function recentMemos(store, date, sd) {
    return store.all('memo').map(normMemo)
      .filter(function (r) { return !r.deleted && r.text && r.date !== date && (!sd || r.date >= sd); })
      .sort(function (a, b) { return a.date !== b.date ? (a.date < b.date ? 1 : -1) : (a.ts < b.ts ? 1 : -1); })
      .slice(0, NOTE_EXAMPLES)
      .map(function (m) { return { date: m.date, ts: m.ts, text: m.text.length > 120 ? m.text.slice(0, 120) + '…' : m.text }; });
  }

  actions.state = function (req, store, env, device) {
    var date = isDateStr(req.date) ? req.date : null;
    if (!date) throw fail('bad_request', 'date が必要です');
    var s = getSettings(store);
    var all = store.all('observe').map(normObs);
    var since = isDateStr(s.last_appointment) && s.last_appointment <= date ? s.last_appointment : addDays(date, -27);
    var sd = startDate(s);
    if (sd && since < sd) since = sd;
    if (since > date) since = date;
    var recorded = all.filter(function (r) { return r.date >= since && r.date <= date && hasObs(r); }).length;
    var sent = store.all('reaction').map(normReaction).sort(function (a, b) { return a.created_at < b.created_at ? 1 : -1; }).slice(0, 5);
    // 前の日が「早く休んだ日」なら、その夜の眠り(この日の「昨夜の眠り」)に添えるため、寝る前の薬の時刻を渡す
    var prev = findOne(all, 'date', addDays(date, -1));
    var earlyPrev = prev && prev.early_bed === 1 && EARLY_NIGHT_RE.test(prev.med_night) ? prev.med_night.split(' ')[1] : '';
    return {
      ok: true, date: date, early_prev: earlyPrev,
      recent_notes: recentNotes(all, date, sd),
      recent_memos: recentMemos(store, date, sd),
      obs: findOne(all, 'date', date),
      health: findOne(healthBetween(store, date, date), 'date', date),
      sleep_times: sleepTimes(store, date, date)[date] || null,
      memos: memosBetween(store, date, date),
      weather: weatherBetween(store, date, date, s.weather_place)[0] || null,
      weather_need: weatherNeed(store, s, env),
      strive: striveStatus(store, s, env),
      sent: sent,
      progress: { since: since, recorded: recorded, days: daysBetween(since, date) + 1 },
      settings: s, images: imageMeta(store)
    };
  };

  actions.saveObs = function (req, store, env, device) {
    if (!isDateStr(req.date)) throw fail('bad_request', 'date が必要です');
    if (req.date > env.today()) throw fail('bad_request', '先の日付には記録できません');
    var sd = startDate(getSettings(store));
    if (sd && req.date < sd) throw fail('bad_request', '記録の開始日(' + md(sd) + ')より前の日には記録できません');
    var existing = findOne(store.all('observe').map(normObs), 'date', req.date);
    var row = existing ? existing : normObs({ date: req.date });
    var changed = false;
    function set(k, v) { if (row[k] !== v) { row[k] = v; changed = true; } }
    for (var tk in OBS_TIMES) {
      if (!(tk in req)) continue;
      var w = toStr(req[tk]).trim();
      if (w && !isHm(w)) throw fail('bad_request', OBS_TIMES[tk] + 'は 07:30 の形です');
      set(tk, w);
    }
    for (var k in OBS_SCALES) {
      if (!(k in req)) continue;
      var n = toInt(req[k]);
      if (n !== null && (n < OBS_SCALES[k][0] || n > OBS_SCALES[k][1])) throw fail('bad_request', k + ' の値が範囲の外です');
      set(k, n);
    }
    MED_FIELDS.forEach(function (f) {
      if (!(f in req)) return;
      var v = toStr(req[f]).trim();
      if (v && !MED_RE.test(v)) throw fail('bad_request', '薬の記録の形が正しくありません');
      set(f, v);
    });
    if ('prn_times' in req) {
      // 他の薬(頓服など)を飲んだ記録の一覧("13:20 痛み止め,18:05")。1 回分は「時刻」か「時刻 薬の名前」。回数は記録の数
      var items = (Array.isArray(req.prn_times)
        ? req.prn_times.map(function (x) { return toStr(x).replace(/,/g, '、'); })
        : toStr(req.prn_times).split(','))
        .map(function (x) { return x.replace(/\s+/g, ' ').trim(); })
        .filter(function (x) { return x; });
      if (items.length > 20 || items.some(function (x) { return !PRN_ITEM_RE.test(x); })) throw fail('bad_request', '他の薬の記録の形が正しくありません');
      var pt = items.join(',');
      set('prn_times', pt);
      set('prn', pt ? pt.split(',').length : null);
    } else if ('prn' in req) {
      var p = toInt(req.prn);
      if (p !== null && (p < 0 || p > 20)) throw fail('bad_request', '他の薬の回数が範囲の外です');
      set('prn', p);
    }
    for (var sk in OBS_SETS) {
      if (!(sk in req)) continue;
      var vals = (Array.isArray(req[sk]) ? req[sk] : toStr(req[sk]).split(',')).map(function (v) { return toStr(v).trim(); });
      if (sk === 'activity' && vals.indexOf('overtime') >= 0 && vals.indexOf('work') < 0) vals.push('work'); // 残業は出勤した日だけ
      set(sk, OBS_SETS[sk].filter(function (a) { return vals.indexOf(a) >= 0; }).join(',')); // 決まった順に並べる
    }
    for (var tk in OBS_TEXTS) if (tk in req) set(tk, toStr(req[tk]).trim().slice(0, OBS_TEXTS[tk]));
    // 「早く休んだ日」は、寝る前の薬が早い時刻の時だけ。時刻を直したり取り消したりしたら外す
    if (row.early_bed !== null && !EARLY_NIGHT_RE.test(row.med_night)) set('early_bed', null);
    if (!changed) return { ok: true, obs: row };
    row.recorded_by = device.name;
    row.updated_at = env.now();
    if (existing) store.update('observe', 'date', req.date, row); else store.insert('observe', row);
    return { ok: true, obs: row };
  };

  actions.addMemo = function (req, store, env, device) {
    if (!isDateStr(req.date)) throw fail('bad_request', 'date が必要です');
    var text = toStr(req.text).trim();
    if (!text) throw fail('bad_request', 'メモが空です');
    var row = { id: env.uuid(), date: req.date, ts: isTimeStr(req.ts) ? req.ts : req.date + 'T00:00', text: text.slice(0, 2000), deleted: 0, created_at: env.now() };
    store.insert('memo', row);
    return { ok: true, memo: normMemo(row), clientId: req.clientId || null };
  };

  // メモの文と時刻を直す。時刻はそのメモの日(深夜 0〜3 時台は次の日付)の中だけ
  actions.updateMemo = function (req, store, env, device) {
    if (!req.id) throw fail('bad_request', 'id が必要です');
    var cur = findOne(store.all('memo').map(normMemo), 'id', String(req.id));
    if (!cur || cur.deleted) throw fail('not_found', 'メモが見つかりません');
    var patch = {};
    if ('text' in req) {
      var text = toStr(req.text).trim();
      if (!text) throw fail('bad_request', 'メモが空です');
      patch.text = text.slice(0, 2000);
    }
    if ('ts' in req) {
      var ts = toStr(req.ts);
      var day = ts.slice(0, 10);
      if (!isTimeStr(ts) || (day !== cur.date && !(day === addDays(cur.date, 1) && ts.slice(11) < '04:00'))) throw fail('bad_request', '時刻の形が正しくありません');
      patch.ts = ts;
    }
    var keys = Object.keys(patch);
    if (!keys.length || keys.every(function (k) { return patch[k] === cur[k]; })) return { ok: true, memo: cur };
    store.update('memo', 'id', cur.id, patch);
    return { ok: true, memo: normMemo(Object.assign({}, cur, patch)) };
  };

  actions.deleteMemo = function (req, store, env, device) {
    if (!req.id) throw fail('bad_request', 'id が必要です');
    if (!store.update('memo', 'id', String(req.id), { deleted: 1 })) throw fail('not_found', 'メモが見つかりません');
    return { ok: true };
  };

  // iPhone のショートカット(連携キー)から届く健康データ。
  // 何度届いてもよい: 眠りは前より短い計算結果では上書きせず、歩数は大きい方を残す
  actions.health = function (req, store, env, device) {
    // ショートカットのキー名の打ち間違い(s の付け忘れ)も受け付ける
    if (isBlank(req.steps_lines) && !isBlank(req.step_lines)) req.steps_lines = req.step_lines;
    if (isBlank(req.sleep_lines) && !isBlank(req.sleep_line)) req.sleep_lines = req.sleep_line;
    var today = env.today();
    var oldest = addDays(today, -31);
    var patches = {};
    function patchFor(d) { if (!patches[d]) patches[d] = {}; return patches[d]; }
    var sd = startDate(getSettings(store));
    function inRange(d) { return d >= oldest && d <= today && (!sd || d >= sd); }

    var nights = nightsOf(sleepSamplesFrom(req));
    Object.keys(nights).forEach(function (d) {
      if (!inRange(d)) return; // 今まさに寝ている途中の夜(明日の分)は、明日の送信で入る
      var n = summarizeNight(nights[d]);
      if (n) { var p = patchFor(d); SLEEP_FIELDS.forEach(function (f) { p[f] = n[f]; }); }
    });
    var steps = stepsByDate(req);
    Object.keys(steps).forEach(function (d) { if (inRange(d)) patchFor(d).steps = Math.round(steps[d]); });
    if (!Object.keys(steps).length && !isBlank(req.steps) && toNum(req.steps) !== null) patchFor(today).steps = Math.round(toNum(req.steps));
    var metrics = metricsByDate(req);
    Object.keys(metrics.byDate).forEach(function (d) {
      if (!inRange(d)) return;
      var m = metrics.byDate[d];
      Object.keys(m).forEach(function (k) { patchFor(d)[k] = k === 'steadiness' ? String(m[k]) : m[k]; });
      patchFor(d).metric_series = metrics.series[d];
    });
    HEALTH_SCALARS.forEach(function (f) {
      if (!(f in req) || isBlank(req[f])) return;
      var v = HEALTH_TEXT[f] ? toStr(req[f]).slice(0, 40) : toNum(req[f]);
      if (v !== null && v !== '') patchFor(today)[f] = v;
    });
    if (!Object.keys(patches).length) {
      throw fail('bad_request', '取り込めるデータがありません(Apple Watch を着けて寝た翌朝に、もう一度試してください)');
    }
    var summary = describeAll(patches);
    // ショートカット(連携キー)からの送信は、本人が「同意」している時だけ保存する
    if (device.role === 'health' && getSettings(store).health_consent !== '1') {
      // 試しの送信では、眠りの段階の数と届いた 1 行目も残す(ショートカットが正しく作れたかを、記録する人が確かめるため)
      var cats = { core: 0, deep: 0, rem: 0, awake: 0, inbed: 0 };
      var catNames = { core: 'コア', deep: '深い', rem: 'レム', awake: '覚醒', inbed: 'ベッド内' };
      sleepSamplesFrom(req).forEach(function (s) { cats[s.cat]++; });
      var stages = Object.keys(cats).filter(function (k) { return cats[k]; }).map(function (k) { return catNames[k] + cats[k]; }).join(' ');
      var firstSleep = toStr(req.sleep_lines).split(/\r?\n/)[0].slice(0, 60);
      var firstSteps = toStr(req.steps_lines).split(/\r?\n/)[0].slice(0, 40);
      var firstMetric = toStr(req.metrics_lines).split(/\r?\n/)[0].slice(0, 70);
      var counts = Object.keys(metrics.raw).map(function (k) { return METRIC_LABEL[k][0] + metrics.raw[k]; }).join(' ');
      var detail = (stages ? ' / 眠りの段階: ' + stages : '') + (firstSleep ? ' / 眠りの1行目: ' + firstSleep : '') + (firstSteps ? ' / 歩数の1行目: ' + firstSteps : '') +
        (counts ? ' / 歩き方・心拍の件数: ' + counts : '') + (firstMetric ? ' / 歩き方・心拍の1行目: ' + firstMetric : '');
      setSetting(store, 'health_try_at', env.now());
      setSetting(store, 'health_try', summary + detail);
      return { ok: false, error: 'no_consent', preview: patches, message: '本人の同意がまだないので、保存しませんでした。読み取れた内容: ' + summary };
    }

    var rows = store.all('health_daily').map(normHealth);
    var saved = [];
    Object.keys(patches).sort().forEach(function (d) {
      var p = patches[d];
      var ex = findOne(rows, 'date', d);
      var write = {};
      if ('sleep_min' in p) {
        var exSleep = ex ? ex.sleep_min : null;
        var useSleep = p.sleep_min !== null
          ? (exSleep === null || p.sleep_min >= exSleep)
          : (exSleep === null && (!ex || ex.inbed_min === null || p.inbed_min >= ex.inbed_min));
        if (useSleep) SLEEP_FIELDS.forEach(function (f) { if (!ex || ex[f] !== p[f]) write[f] = p[f]; });
      }
      if ('steps' in p && (!ex || ex.steps === null || p.steps > ex.steps)) write.steps = p.steps;
      if (p.metric_series) {
        // 前に届いた時刻ごとの値と合わせ、その日の平均も全部から出し直す
        var merged = mergeSeries(ex ? ex.metric_series : null, p.metric_series);
        var json = JSON.stringify(merged);
        if (!ex || JSON.stringify(ex.metric_series) !== json) write.metric_series = json;
        var avgs = seriesAverages(merged);
        Object.keys(avgs).forEach(function (k) { p[k] = k === 'steadiness' ? String(avgs[k]) : avgs[k]; });
      }
      HEALTH_SCALARS.forEach(function (f) { if (f in p && (!ex || ex[f] !== p[f])) write[f] = p[f]; });
      if (!Object.keys(write).length) return;
      write.source = toStr(req.source).slice(0, 20) || device.role;
      write.updated_at = env.now();
      if (ex) store.update('health_daily', 'date', d, write);
      else { write.date = d; store.insert('health_daily', write); }
      saved.push(d);
    });
    setSetting(store, 'health_last_at', env.now());
    setSetting(store, 'health_last', summary);
    return { ok: true, dates: saved, message: summary + ' を受け取りました' };
  };

  // ショートカットの最初の確認。同じ「区切り」の中ですでに受け取っていれば "no"(送らなくてよい)
  // 同意の前(試しの送信)と、まだ一度も受け取っていない時は、いつでも "yes"
  actions.need = function (req, store, env, device) {
    var s = getSettings(store);
    if (s.health_consent !== '1' || !s.health_last_at) return { ok: true, send: 'yes' };
    var last = Date.parse(s.health_last_at);
    if (isNaN(last)) return { ok: true, send: 'yes' };
    var per = s.health_per_day === '1' ? 1 : 2;
    return { ok: true, send: slotKey(Date.parse(env.now()), per) === slotKey(last, per) ? 'no' : 'yes' };
  };

  // ヘルスケア連携の同意(agree: 1)と取り消し(agree: 0)。同意できるのは本人の端末だけ。止めるのは家族もできる
  actions.consentHealth = function (req, store, env, device) {
    var agree = truthy(req.agree);
    if (agree && device.role !== 'patient') throw fail('forbidden', '同意は本人の iPhone で行います');
    setSetting(store, 'health_consent', agree ? '1' : '0');
    setSetting(store, 'health_consent_at', env.now());
    setSetting(store, 'health_consent_by', device.name);
    return { ok: true, settings: settingsFor(device, store) };
  };

  actions.react = function (req, store, env, device) {
    if (!isReactionType(req.type)) throw fail('bad_request', 'type が不正です');
    // label / image は送信時の見た目の控え(種類を消した後でも、本人の画面で同じように表示できるようにする)
    var row = { id: env.uuid(), date: isDateStr(req.date) ? req.date : env.today(), from_name: device.name, type: req.type,
      message: toStr(req.message).slice(0, 200), seen: 0, created_at: env.now(),
      label: toStr(req.label).slice(0, 30), image: toStr(req.image).slice(0, 300) };
    store.insert('reaction', row);
    return { ok: true, reaction: normReaction(row) };
  };

  actions.seenReactions = function (req, store, env, device) {
    var ids = Array.isArray(req.ids) ? req.ids : [];
    ids.forEach(function (id) { store.update('reaction', 'id', String(id), { seen: 1 }); });
    return { ok: true };
  };

  actions.reactions = function (req, store, env, device) {
    var from = isDateStr(req.from) ? req.from : addDays(env.today(), -30);
    var list = store.all('reaction').map(normReaction).filter(function (r) { return r.date >= from; });
    return { ok: true, reactions: list };
  };

  actions.getSettings = function (req, store, env, device) {
    return { ok: true, settings: getSettings(store) };
  };

  actions.saveSettings = function (req, store, env, device) {
    var s = req.settings || {};
    if ('health_shortcut_url' in s) {
      var u = toStr(s.health_shortcut_url).trim();
      if (u && !/^https:\/\/(www\.)?icloud\.com\/shortcuts\/[A-Za-z0-9]+/.test(u)) {
        throw fail('bad_request', 'ショートカットのリンクは https://www.icloud.com/shortcuts/… の形です');
      }
      s.health_shortcut_url = u;
    }
    if ('weather_place' in s) s.weather_place = placeOf(s.weather_place);
    if ('strive_on' in s) s.strive_on = truthy(s.strive_on) ? '1' : '0';
    if ('strive_thanks' in s) s.strive_thanks = thanksJson(s.strive_thanks);
    if ('strive_ask_msg' in s) s.strive_ask_msg = msgLines(s.strive_ask_msg).map(function (x) { return x.slice(0, 120); }).slice(0, 12).join('\n');
    if ('strive_ask' in s) {
      var ask = toStr(s.strive_ask).trim();
      if (ask && !isDateStr(ask)) throw fail('bad_request', '案内を出す日は 2026-11-22 の形です');
      s.strive_ask = ask;
    }
    for (var k in s) {
      if (!(k in DEFAULT_SETTINGS) || PROTECTED_SETTINGS[k]) continue;
      setSetting(store, k, toStr(s[k]).slice(0, 2000));
    }
    return { ok: true, settings: getSettings(store) };
  };

  actions.report = function (req, store, env, device) {
    var to = isDateStr(req.to) ? req.to : env.today();
    var from = isDateStr(req.from) ? req.from : addDays(to, -41);
    var sd = startDate(getSettings(store));
    if (sd && from < sd) from = sd;
    if (from > to) from = to;
    if (daysBetween(from, to) > 400) throw fail('bad_request', '期間が長すぎます');
    return {
      ok: true, from: from, to: to,
      obs: obsBetween(store, from, to), health: healthBetween(store, from, to), memos: memosBetween(store, from, to),
      sleep_times: sleepTimes(store, from, to),
      weather: weatherBetween(store, from, to, getSettings(store).weather_place),
      settings: getSettings(store)
    };
  };

  // ---------- 天気と気圧 ----------
  // 場所 "35.68,139.77" を小数 2 桁(約 1km)にそろえる。空は空のまま(調べない)
  function placeOf(v) {
    var t = toStr(v).replace(/[０-９．，－]/g, function (c) { return String.fromCharCode(c.charCodeAt(0) - 0xFEE0); }).replace(/[、\s]+/g, ',').replace(/^,+|,+$/g, '');
    if (!t) return '';
    var m = /^(-?\d{1,2}(?:\.\d+)?),+(-?\d{1,3}(?:\.\d+)?)$/.exec(t);
    var lat = m ? parseFloat(m[1]) : NaN, lon = m ? parseFloat(m[2]) : NaN;
    if (!m || Math.abs(lat) > 90 || Math.abs(lon) > 180) throw fail('bad_request', '場所は「緯度,経度」の数字で入れてください(例: 35.68,139.77)');
    return lat.toFixed(2) + ',' + lon.toFixed(2);
  }
  function round1(v) { return Math.round(v * 10) / 10; }
  // 1 時間ごとの値(24 個まで)。数字でないものは null
  function hourList(a) {
    return (Array.isArray(a) ? a.slice(0, 24) : []).map(function (v) { return typeof v === 'number' && isFinite(v) ? round1(v) : null; });
  }
  function numsOf(a) { return a.filter(function (v) { return v !== null; }); }
  function meanOf(a) { return a.length ? a.reduce(function (x, y) { return x + y; }, 0) / a.length : null; }
  function numOrNull(v) { return typeof v === 'number' && isFinite(v) ? v : null; }

  // 記録する人のアプリが取ってきた天気を、日ごとにまとめて入れる。
  // days: [{ date, p: [1 時間ごとの気圧], t: [気温], h: [湿度], t_max, t_min, precip, wcode, final }]
  actions.saveWeather = function (req, store, env, device) {
    var s = getSettings(store);
    if (!s.weather_place) throw fail('bad_request', '天気を調べる場所が設定されていません');
    if (toStr(req.place) !== s.weather_place) throw fail('place_changed', '天気を調べる場所が変わりました。もう一度読み込みます');
    var today = env.today();
    var oldest = addDays(today, -(WEATHER_BACK + 30));
    var rows = store.all('weather').map(normWeather);
    var saved = [], seen = {};
    (Array.isArray(req.days) ? req.days.slice(0, WEATHER_BACK + 31) : []).forEach(function (d) {
      if (!d || !isDateStr(d.date) || seen[d.date] || d.date < oldest || d.date > addDays(today, 1)) return;
      seen[d.date] = true;
      var p = hourList(d.p), t = hourList(d.t), h = hourList(d.h);
      var pv = numsOf(p), tv = numsOf(t), hv = numsOf(h);
      if (pv.length < 18) return; // 1 日の大半がそろっていない日は入れない
      // その日の中で下がった幅: それまでのいちばん高い気圧から、どれだけ下がったかの最大
      var top = -Infinity, drop = 0;
      pv.forEach(function (v) { if (v > top) top = v; if (top - v > drop) drop = top - v; });
      var tMax = numOrNull(d.t_max), tMin = numOrNull(d.t_min);
      var row = {
        date: d.date, place: s.weather_place,
        p_mean: round1(meanOf(pv)), p_min: Math.min.apply(null, pv), p_max: Math.max.apply(null, pv), p_drop: round1(drop),
        t_max: tMax !== null ? round1(tMax) : tv.length ? Math.max.apply(null, tv) : null,
        t_min: tMin !== null ? round1(tMin) : tv.length ? Math.min.apply(null, tv) : null,
        t_mean: tv.length ? round1(meanOf(tv)) : null, humidity: hv.length ? Math.round(meanOf(hv)) : null,
        precip: numOrNull(d.precip) !== null ? round1(d.precip) : null,
        wcode: numOrNull(d.wcode) !== null && d.wcode >= 0 && d.wcode < 100 ? Math.round(d.wcode) : null,
        hourly: JSON.stringify({ p: p, t: t }),
        final: truthy(d.final) && d.date <= today ? 1 : 0, updated_at: env.now()
      };
      var ex = findOne(rows, 'date', d.date);
      if (ex && ex.final && ex.place === s.weather_place) return; // そろった日は書き直さない
      if (ex) store.update('weather', 'date', d.date, row); else store.insert('weather', row);
      saved.push(d.date);
    });
    return { ok: true, dates: saved };
  };

  actions.createKey = function (req, store, env, device) {
    var token = env.randomToken();
    var now = env.now();
    store.insert('devices', { id: env.uuid(), token_hash: env.sha256(token), role: 'health', name: toStr(req.name) || 'ヘルスケア連携', created_at: now, last_seen: now });
    return { ok: true, token: token };
  };

  // ---------- 画像(サイトから登録したもの。スプレッドシートの image シートに入る) ----------
  actions.getImage = function (req, store, env, device) {
    var id = toStr(req.id);
    if (!/^[A-Za-z0-9-]{8,64}$/.test(id)) throw fail('bad_request', 'id が不正です');
    var r = store.find ? store.find('image', 'id', id) : findOne(store.all('image'), 'id', id);
    if (!r || truthy(r.deleted)) throw fail('not_found', '画像が見つかりません');
    var b64 = '';
    for (var i = 0; i < IMAGE_PARTS; i++) b64 += toStr(r['d' + i]).replace(/^~/, '');
    return { ok: true, id: id, mime: toStr(r.mime), data: 'data:' + toStr(r.mime) + ';base64,' + b64 };
  };

  actions.uploadImage = function (req, store, env, device) {
    var m = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+\/]+=*)$/.exec(toStr(req.data));
    if (!m) throw fail('bad_request', '画像の形式が読めません(PNG・JPEG・WebP・GIF)');
    var b64 = m[2];
    if (b64.length > IMAGE_PARTS * IMAGE_CHUNK) throw fail('too_large', '画像が大きすぎます(約 300KB まで)');
    if (imageMeta(store).length >= 100) throw fail('too_many', '登録できる画像は 100 枚までです。使っていない画像を消してください');
    var row = { id: env.uuid(), name: toStr(req.name).trim().slice(0, 30) || '画像', mime: m[1],
      w: toInt(req.w), h: toInt(req.h), created_at: env.now(), deleted: 0 };
    for (var i = 0; i < IMAGE_PARTS; i++) {
      var c = b64.slice(i * IMAGE_CHUNK, (i + 1) * IMAGE_CHUNK);
      row['d' + i] = c ? '~' + c : ''; // 先頭の ~ は、+ や = で始まる文字を数式と間違えさせないための印
    }
    store.insert('image', row);
    return { ok: true, image: normImageMeta(row) };
  };

  actions.deleteImage = function (req, store, env, device) {
    var id = toStr(req.id);
    var patch = { deleted: 1 };
    for (var i = 0; i < IMAGE_PARTS; i++) patch['d' + i] = '';
    if (!id || !store.update('image', 'id', id, patch)) throw fail('not_found', '画像が見つかりません');
    return { ok: true };
  };

  // 画面のどこにどの画像を出すか(slots)と、リアクションの種類(reactions)
  actions.saveImageConfig = function (req, store, env, device) {
    var c = req.config || {};
    var out = {};
    if (c.slots && typeof c.slots === 'object') {
      out.slots = {};
      SLOT_KEYS.forEach(function (k) { if (typeof c.slots[k] === 'string') out.slots[k] = c.slots[k].slice(0, 80); });
    }
    if (Array.isArray(c.reactions)) {
      var seen = {};
      out.reactions = c.reactions.filter(function (r) {
        if (!r || !isReactionType(r.id) || seen[r.id]) return false;
        seen[r.id] = 1;
        return true;
      }).slice(0, 40).map(function (r) {
        return { id: String(r.id), label: toStr(r.label).trim().slice(0, 30) || String(r.id), image: toStr(r.image).slice(0, 80) };
      });
    }
    setSetting(store, 'image_config', JSON.stringify(out));
    return { ok: true, settings: getSettings(store) };
  };

  // ---------- StrivePD のスクショ(本人も記録する人も送れる・見られる。本人が消せるのは自分で送った 1 枚ずつ) ----------
  // 1 枚ずつ送る。入るのは「送ってもらう週」(striveWeek)か、week で選んだ週(STRIVE_BACK 週間前まで)。
  // その週が 8 枚になったら送り終わり(本人が送った時は、その週のお礼のスタンプが届く)
  // 記録する人が本人の分に足す時は、送る前に「本人の画面です」と確かめたこと(confirm = 'patient')が要る
  actions.striveUpload = function (req, store, env, device) {
    if (device.role === 'supporter' && req.confirm !== 'patient') throw fail('confirm_needed', '本人の StrivePD に足す時は、「本人の画面です」を確かめてから送ってください');
    var cells = shotCells(req.data);
    var s = getSettings(store);
    var target = striveWeek(env.today());
    // 画面の文字から日付を読めていれば、その日を含む週に入れる(いつの画面でも)。読めなければ、選んだ週か送ってもらう週
    var sd = shotDateFrom(req, env.today());
    var week = sd ? weekStart(sd.sdate) : target;
    if (!sd && !isBlank(req.week) && req.week !== target) {
      if (!striveWeekOk(req.week, target)) throw fail('bad_request', 'この週には足せません(' + STRIVE_BACK + '週間前までの、月曜日から始まる週)');
      week = req.week;
    }
    var all = striveMeta(store);
    if (all.length >= STRIVE_MAX) throw fail('too_many', '保存できる枚数がいっぱいです(記録する人が「一覧」で古い週を消すと、また送れます)');
    var n = all.filter(function (r) { return r.week === week; }).length;
    if (n >= STRIVE_WEEK_MAX) throw fail('too_many', 'この週の分は ' + STRIVE_WEEK_MAX + ' 枚までです');
    var hash = checkShotHash(store, req.hash, 'patient');
    var info = shotInfo(store, 'patient');
    var before = weekCover(all, info, week).slots;
    var row = { id: env.uuid(), week: week, name: toStr(req.name).trim().slice(0, 40), mime: cells.mime, w: toInt(req.w), h: toInt(req.h),
      by: device.role, created_at: env.now(), deleted: 0 };
    for (var i = 0; i < IMAGE_PARTS; i++) row['d' + i] = cells['d' + i];
    store.insert('strive', row);
    if (hash) store.insert('shot_hash', { hash: hash, kind: 'patient', id: row.id, created_at: row.created_at });
    if (sd) { putShotDate(store, env, 'patient', row.id, sd, device.role); info[row.id] = sd; }
    var after = weekCover(all.concat([normStrive(row)]), info, week).slots;
    var isTarget = week === target;
    var finished = isTarget ? isDateStr(s.strive_done_week) && s.strive_done_week >= week : (before >= STRIVE_FULL || !!stampsOf(s)[week]);
    var thanks = !finished && after >= STRIVE_FULL ? finishStrive(store, s, env, device, week, isTarget) : null;
    var item = normStrive(row);
    item.sdate = sd ? sd.sdate : ''; item.sto = sd ? sd.sto : ''; item.skind = sd ? sd.skind : ''; item.smon = sd ? sd.smon : null;
    return { ok: true, item: item, strive: striveStatus(store, s, env), thanks: thanks };
  };

  // 「これでおしまい」(8 枚そろわなくても送り終わりにする)
  actions.striveDone = function (req, store, env, device) {
    var s = getSettings(store);
    var st = striveStatus(store, s, env);
    if (st.done) return { ok: true, strive: st, thanks: null };
    if (!st.count) throw fail('bad_request', 'まだ 1 枚も届いていません');
    var thanks = finishStrive(store, s, env, device, st.week, true);
    return { ok: true, strive: striveStatus(store, s, env), thanks: thanks };
  };

  // 届いたスクショの一覧(画像のデータは入れない。古い順)と、本人に届けたお礼のスタンプの控え
  actions.striveList = function (req, store, env, device) {
    var s = getSettings(store);
    var items = withInfo(striveMeta(store), shotInfo(store, 'patient')).sort(function (a, b) { return a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0; });
    return { ok: true, items: items, stamps: stampsOf(s), strive: striveStatus(store, s, env) };
  };

  actions.getStrive = function (req, store, env, device) {
    var id = toStr(req.id);
    if (!/^[A-Za-z0-9-]{8,64}$/.test(id)) throw fail('bad_request', 'id が不正です');
    var r = store.find ? store.find('strive', 'id', id) : findOne(store.all('strive'), 'id', id);
    if (!r || truthy(r.deleted)) throw fail('not_found', '画像が見つかりません');
    var b64 = '';
    for (var i = 0; i < IMAGE_PARTS; i++) b64 += toStr(r['d' + i]).replace(/^~/, '');
    return { ok: true, id: id, mime: toStr(r.mime), data: 'data:' + toStr(r.mime) + ';base64,' + b64 };
  };

  // 1 枚(id)か、1 週間分(week = 月曜日)を消す。データの列を空にして、行は「消した」印で残す
  // 本人が消せるのは、自分で送った 1 枚ずつだけ(まちがえて選んだ写真を消せるように)
  actions.striveDelete = function (req, store, env, device) {
    var patch = { deleted: 1 };
    for (var i = 0; i < IMAGE_PARTS; i++) patch['d' + i] = '';
    if (device.role === 'patient') {
      var oid = toStr(req.id);
      var one = oid ? (store.find ? store.find('strive', 'id', oid) : findOne(store.all('strive'), 'id', oid)) : null;
      if (!one || truthy(one.deleted)) throw fail('not_found', '画像が見つかりません');
      if (toStr(one.by) !== 'patient') throw fail('forbidden', 'この画像は消せません');
      store.update('strive', 'id', oid, patch);
      return { ok: true, deleted: 1 };
    }
    var ids = [];
    if (isDateStr(req.week)) ids = striveMeta(store).filter(function (r) { return r.week === req.week; }).map(function (r) { return r.id; });
    else if (toStr(req.id)) ids = [toStr(req.id)];
    else throw fail('bad_request', 'id か week が必要です');
    var n = 0;
    ids.forEach(function (id) { if (store.update('strive', 'id', id, patch)) n++; });
    if (!n && !isDateStr(req.week)) throw fail('not_found', '画像が見つかりません');
    return { ok: true, deleted: n };
  };

  // ---------- StrivePD のスクショの日付を入れる・直す(記録する人だけ) ----------
  // kind = patient(本人の分)か ref(比較用)。skind = '' なら「日付なし」に戻す。日付から週(月曜日)も入れ直す
  actions.shotDate = function (req, store, env, device) {
    var kind = req.kind === 'ref' ? 'ref' : 'patient';
    var table = kind === 'ref' ? 'strive_ref' : 'strive';
    var id = toStr(req.id);
    var cur = id ? (kind === 'ref' ? refMeta(store) : striveMeta(store)).filter(function (r) { return r.id === id; })[0] : null;
    if (!cur) throw fail('not_found', '画像が見つかりません');
    var sd = null;
    if (toStr(req.skind)) {
      sd = shotDateFrom(req, env.today());
      if (!sd) throw fail('bad_request', '日付が正しくありません(きょうから ' + SHOT_PAST + ' 日前まで。週は月曜日から日曜日)');
      var old = shotInfo(store, kind)[id];
      if (sd.skind === 'day' && sd.smon === null && old && old.smon !== null) sd.smon = old.smon; // 読んであるモニタリング時間はそのまま
    }
    putShotDate(store, env, kind, id, sd, req.auto ? 'ocr' : device.role);
    var week = sd ? weekStart(sd.sdate) : cur.week;
    if (week !== cur.week) store.update(table, 'id', id, { week: week });
    return { ok: true, id: id, week: week, sdate: sd ? sd.sdate : '', sto: sd ? sd.sto : '', skind: sd ? sd.skind : '', smon: sd ? sd.smon : null };
  };

  // ---------- StrivePD のアップ画面を保存する(組み合わせ screens と、カレンダーの指定 days) ----------
  // screens を送ると全部入れ替える。days は送らなければ今のまま(消した組み合わせの日と、60 日より前の日は落とす)
  actions.saveScreens = function (req, store, env, device) {
    var s = getSettings(store);
    var list = screensOf(s);
    if ('screens' in req) {
      if (!Array.isArray(req.screens)) throw fail('bad_request', 'screens が不正です');
      if (req.screens.length > SCREEN_MAX) throw fail('too_many', 'アップ画面の組み合わせは ' + SCREEN_MAX + ' 種類までです');
      var seen = {};
      list = req.screens.map(function (x) {
        var id = toStr(x && x.id);
        if (!/^s[a-z0-9]{1,15}$/.test(id) || seen[id]) throw fail('bad_request', '組み合わせの id が不正です');
        seen[id] = 1;
        return { id: id, before: screenPart(x.before), after: screenPart(x.after) };
      });
      setSetting(store, 'strive_screens', list.length ? JSON.stringify(list) : '');
    }
    var days = 'days' in req ? req.days : screenDaysOf(s);
    if (!days || typeof days !== 'object' || Array.isArray(days)) throw fail('bad_request', 'days が不正です');
    var ids = {};
    list.forEach(function (x) { ids[x.id] = 1; });
    var from = addDays(env.today(), -60);
    var keys = Object.keys(days).filter(function (d) { return isDateStr(d) && d >= from && ids[toStr(days[d])]; }).sort();
    if (keys.length > SCREEN_DAYS_MAX) throw fail('too_many', 'カレンダーで指定できるのは ' + SCREEN_DAYS_MAX + ' 日までです');
    var out = {};
    keys.forEach(function (d) { out[d] = toStr(days[d]); });
    setSetting(store, 'strive_screen_days', keys.length ? JSON.stringify(out) : '');
    return { ok: true, settings: getSettings(store) };
  };

  // ---------- 比較用: 記録する人自身の StrivePD のスクショ(記録する人だけ。本人の分とは別のシート) ----------
  // 送る前に「私のスクショです」と確かめたこと(confirm = 'self')が要る。週は、送ってもらう週の 8 週間前から、きょうを含む週まで
  actions.refUpload = function (req, store, env, device) {
    if (req.confirm !== 'self') throw fail('confirm_needed', '比較用に入れる時は、「私の StrivePD の画面です」を確かめてから送ってください');
    var cells = shotCells(req.data);
    var target = striveWeek(env.today()), cur = weekStart(env.today());
    var sd = shotDateFrom(req, env.today()); // 画面の文字から読んだ日付があれば、その日を含む週に入れる
    var week = sd ? weekStart(sd.sdate) : isBlank(req.week) ? target : req.week;
    if (!sd && !(isDateStr(week) && dowOf(week) === 1 && week <= cur && week >= addDays(target, -7 * (STRIVE_BACK - 1)))) {
      throw fail('bad_request', 'この週には入れられません(' + STRIVE_BACK + '週間前から今週までの、月曜日から始まる週)');
    }
    var all = refMeta(store);
    if (all.length >= REF_MAX) throw fail('too_many', '比較用の画像がいっぱいです(「一覧」で古い週を消すと、また入れられます)');
    if (all.filter(function (r) { return r.week === week; }).length >= REF_WEEK_MAX) throw fail('too_many', 'この週の分は ' + REF_WEEK_MAX + ' 枚までです');
    var hash = checkShotHash(store, req.hash, 'ref');
    var row = { id: env.uuid(), week: week, name: toStr(req.name).trim().slice(0, 40), mime: cells.mime, w: toInt(req.w), h: toInt(req.h),
      by: device.role, owner: toStr(req.owner).trim().slice(0, 30) || device.name, created_at: env.now(), deleted: 0 };
    for (var i = 0; i < IMAGE_PARTS; i++) row['d' + i] = cells['d' + i];
    store.insert('strive_ref', row);
    if (hash) store.insert('shot_hash', { hash: hash, kind: 'ref', id: row.id, created_at: row.created_at });
    if (sd) putShotDate(store, env, 'ref', row.id, sd, device.role);
    var item = normRef(row);
    item.sdate = sd ? sd.sdate : ''; item.sto = sd ? sd.sto : ''; item.skind = sd ? sd.skind : ''; item.smon = sd ? sd.smon : null;
    return { ok: true, item: item };
  };
  // 比較用の一覧(画像のデータは入れない。古い順)。target = 送ってもらう週、cur = きょうを含む週、back = さかのぼれる週の数
  actions.refList = function (req, store, env, device) {
    var items = withInfo(refMeta(store), shotInfo(store, 'ref')).sort(function (a, b) { return a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0; });
    return { ok: true, items: items, target: striveWeek(env.today()), cur: weekStart(env.today()), back: STRIVE_BACK };
  };
  actions.getRef = function (req, store, env, device) {
    var id = toStr(req.id);
    if (!/^[A-Za-z0-9-]{8,64}$/.test(id)) throw fail('bad_request', 'id が不正です');
    var r = store.find ? store.find('strive_ref', 'id', id) : findOne(store.all('strive_ref'), 'id', id);
    if (!r || truthy(r.deleted)) throw fail('not_found', '画像が見つかりません');
    var b64 = '';
    for (var i = 0; i < IMAGE_PARTS; i++) b64 += toStr(r['d' + i]).replace(/^~/, '');
    return { ok: true, id: id, mime: toStr(r.mime), data: 'data:' + toStr(r.mime) + ';base64,' + b64 };
  };
  actions.refDelete = function (req, store, env, device) {
    var patch = { deleted: 1 };
    for (var i = 0; i < IMAGE_PARTS; i++) patch['d' + i] = '';
    var ids = [];
    if (isDateStr(req.week)) ids = refMeta(store).filter(function (r) { return r.week === req.week; }).map(function (r) { return r.id; });
    else if (toStr(req.id)) ids = [toStr(req.id)];
    else throw fail('bad_request', 'id か week が必要です');
    var n = 0;
    ids.forEach(function (id) { if (store.update('strive_ref', 'id', id, patch)) n++; });
    if (!n && !isDateStr(req.week)) throw fail('not_found', '画像が見つかりません');
    return { ok: true, deleted: n };
  };

  // 役割ごとに許可するアクション。
  // patient(本人): くまの部屋を見る・ひとことに「ありがとう」・連携の同意・StrivePD のスクショを送る/見る/自分の分を消すことだけ。記録は読めない
  // health(ショートカットの連携キー): 健康データを送ることだけ
  var ALLOW = {
    patient:   ['me', 'room', 'seenReactions', 'consentHealth', 'getImage', 'striveUpload', 'striveDone', 'striveList', 'getStrive', 'striveDelete'],
    supporter: ['me', 'state', 'saveObs', 'addMemo', 'updateMemo', 'deleteMemo', 'react', 'reactions', 'getSettings', 'saveSettings', 'report',
                'createKey', 'consentHealth', 'getImage', 'uploadImage', 'deleteImage', 'saveImageConfig', 'saveWeather',
                'striveUpload', 'striveDone', 'striveList', 'getStrive', 'striveDelete', 'refUpload', 'refList', 'getRef', 'refDelete', 'saveScreens', 'shotDate'],
    health:    ['health', 'need']
  };

  function handle(req, store, env) {
    try {
      req = req || {};
      var action = toStr(req.action);
      if (!action) return { ok: false, error: 'bad_request', message: 'action が必要です' };
      if (action === 'ping' || action === 'login') return actions[action](req, store, env);
      if (!actions[action]) return { ok: false, error: 'bad_request', message: '不明な action: ' + action };
      var device = authenticate(req, store, env);
      if ((ALLOW[device.role] || []).indexOf(action) < 0) return { ok: false, error: 'forbidden', message: 'この操作はできません' };
      return actions[action](req, store, env, device);
    } catch (e) {
      return { ok: false, error: e.code || 'error', message: e.message || String(e) };
    }
  }

  return { VERSION: VERSION, TABLES: TABLES, DEFAULT_SETTINGS: DEFAULT_SETTINGS, handle: handle, addDays: addDays, summarizeNight: summarizeNight, screenWeekIndex: screenWeekIndex };
})();
