(() => {
  'use strict';

  const service = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
  const rxId = '6e400002-b5a3-f393-e0a9-e50e24dcca9e';
  const txId = '6e400003-b5a3-f393-e0a9-e50e24dcca9e';
  const connect = document.getElementById('connect');
  const start = document.getElementById('start');
  const stop = document.getElementById('stop');
  const status = document.getElementById('status');
  const capacity = document.getElementById('capacity');
  const attitude = document.getElementById('attitude');
  const tail = document.getElementById('tail');
  const rise = document.getElementById('rise');
  const roll = document.getElementById('roll');
  const history = document.getElementById('history');
  const refresh = document.getElementById('refresh');
  const list = document.getElementById('records');
  const recordNote = document.getElementById('record-note');
  const exportPanel = document.getElementById('export');
  const download = document.getElementById('file');
  const share = document.getElementById('share');

  let device;
  let rx;
  let tx;
  let pending;
  let busy = false;
  let board;
  let slot;
  let timer;
  let lastPose = 0;
  let lastCapacity = 0;
  let csvFile;
  let csvUrl;

  function render() {
    connect.hidden = Boolean(board);
    connect.disabled = busy || !navigator.bluetooth;
    start.disabled = busy || !board?.ready || board.active;
    stop.disabled = busy || !board?.active;
    history.hidden = !board && !csvFile;
    const locked = busy || !board?.ready || board.active;
    refresh.disabled = locked;
    list.querySelectorAll('button').forEach(button => { button.disabled = locked; });
  }

  function onPacket(event) {
    const data = event.target.value;
    if (!data || data.byteLength !== 20) return;
    const tag = data.getUint8(0);
    if (tag === 0x50 && data.getUint8(1) === 1) {
      const now = Date.now();
      if (now - lastPose < 250) return;
      lastPose = now;
      attitude.hidden = false;
      const angle = (offset, negative, positive) => {
        const value = data.getInt16(offset, true) / 100;
        return Math.abs(value) < 0.05 ? '0.0°' : (value < 0 ? negative : positive) + Math.abs(value).toFixed(1) + '°';
      };
      tail.textContent = (data.getUint8(2) & 1) ? angle(12, '左 ', '右 ') : '—';
      rise.textContent = angle(16, '下 ', '上 ');
      roll.textContent = angle(14, '−', '+');
    } else if (pending && (
      (tag === 0x52 && data.getUint8(1) === pending.code) ||
      (tag === 0x44 && pending.code === 0x52 && data.getUint8(1) === pending.index)
    )) {
      pending.receive(data);
    }
  }

  async function request(op, index = 0) {
    const [reply] = await exchange(op, index);
    return reply;
  }

  function exchange(op, index, firstFrame = 0, count = 1) {
    if (pending || !rx) throw new Error('蓝牙尚未就绪');
    const writer = rx;
    const code = op.charCodeAt(0);
    const packet = new Uint8Array(count * 4);
    for (let i = 0; i < count; i++) {
      const frame = firstFrame + i;
      packet.set([code, index | ((frame >>> 16) << 7), frame & 255, (frame >>> 8) & 255], i * 4);
    }
    return new Promise((resolve, reject) => {
      let writeDone = false;
      let received = 0;
      const replies = new Array(count);
      const finish = (error, result) => {
        if (pending?.finish !== finish) return;
        clearTimeout(timeout);
        pending = undefined;
        if (error) reject(error);
        else resolve(result);
      };
      const receive = data => {
        const isFrame = data.getUint8(0) === 0x44;
        if (op === 'R' && !isFrame && count > 1) return;
        const position = isFrame ? (data.getUint16(2, true) - firstFrame) & 65535 : 0;
        if (position >= count || replies[position]) return;
        replies[position] = new DataView(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
        received++;
        if (writeDone && received === count) finish(null, replies);
      };
      const timeout = setTimeout(() => {
        if (count > 1 && writeDone) finish(null, replies);
        else finish(new Error('蓝牙写入或小板回复超时'));
      }, count > 1 ? 1800 : op === 'D' ? 18000 : 4500);
      pending = { code, index, receive, finish };
      // The notification can arrive before the browser finishes the GATT write.
      Promise.resolve().then(() => writer.writeValueWithResponse ?
        writer.writeValueWithResponse(packet) : writer.writeValue(packet)).then(() => {
        writeDone = true;
        if (received === count) finish(null, replies);
      }, finish);
    });
  }

  function disconnect() {
    clearTimeout(timer);
    pending?.finish(new Error('蓝牙已断开'));
    tx?.removeEventListener('characteristicvaluechanged', onPacket);
    device?.removeEventListener('gattserverdisconnected', disconnect);
    rx = tx = board = device = undefined;
    slot = undefined;
    attitude.hidden = capacity.hidden = true;
    list.replaceChildren();
    lastCapacity = lastPose = 0;
    status.textContent = '蓝牙已断开。重新连接可查看录制状态。';
    render();
  }

  async function readState(keepStatus = false) {
    const info = await request('I');
    if (info.getUint8(2) !== 0) throw new Error('小板状态读取失败');
    const flags = info.getUint8(4);
    const wasActive = board?.active;
    board = { active: Boolean(flags & 2), ready: (flags & 13) === 5, slots: info.getUint8(5) };
    if ((flags & 32) && Date.now() - lastCapacity >= 3000) {
      lastCapacity = Date.now();
      const kib = (info.getUint32(12, true) / 1024).toFixed(0);
      const seconds = Math.floor(info.getUint32(16, true) / 200);
      capacity.textContent = '剩余 ' + kib + ' KiB · 约 ' + Math.floor(seconds / 60) + ' 分 ' + (seconds % 60) + ' 秒';
      capacity.hidden = false;
    }
    if (board.active) {
      status.textContent = '正在录制 · ' + info.getUint32(8, true) + ' 帧';
      return;
    }
    if (slot !== undefined) {
      const saved = await request('L', slot);
      slot = undefined;
      if (saved.getUint8(2) === 0 && saved.getUint32(4, true) > 0 && saved.getUint8(12) === 2) {
        status.textContent = '空间已满，小板已自动保存。';
        await refreshRecords();
        return;
      }
      status.textContent = '录制已停止，请核对小板上的记录。';
      await refreshRecords();
      return;
    }
    if (wasActive) await refreshRecords();
    if (keepStatus && !wasActive) return;
    status.textContent = board.ready ? '小板已连接，可以录制。' :
      (flags & 8) ? '小板正在待机，请先唤醒。' : '小板存储或传感器未就绪。';
  }

  async function header(index) {
    const reply = await request('L', index);
    if (reply.getUint8(2) !== 0 || reply.getUint8(3) !== index) throw new Error('小板记录读取失败');
    return { frames: reply.getUint32(4, true), duration: reply.getUint32(8, true), reason: reply.getUint8(12) };
  }

  async function refreshRecords() {
    if (!board?.ready || board.active) return;
    const rows = [];
    for (let index = 0; index < board.slots; index++) {
      const item = await header(index);
      if (!item.frames) continue;
      const row = document.createElement('li');
      const meta = document.createElement('div');
      const name = document.createElement('strong');
      name.textContent = '记录槽 ' + (index + 1);
      const detail = document.createElement('small');
      detail.textContent = (item.duration / 1e6).toFixed(2) + ' 秒 · ' + item.frames + ' 帧' +
        (item.reason === 2 ? ' · 自动保存' : '');
      meta.append(name, detail);
      const actions = document.createElement('div');
      actions.className = 'actions';
      const take = document.createElement('button');
      take.className = 'small';
      take.textContent = '取回 CSV';
      take.onclick = () => run(() => exportRecord(index, item));
      const remove = document.createElement('button');
      remove.className = 'secondary small';
      remove.textContent = '删除';
      remove.onclick = () => {
        if (!window.confirm('删除小板上的记录槽 ' + (index + 1) + '？')) return;
        return run(async () => {
          if (!await verifyRecord(index, item)) return;
          const reply = await request('D', index);
          await readState(true);
          await refreshRecords();
          recordNote.textContent = reply.getUint8(2) === 0 ? '已从小板删除。' : '小板未确认删除。';
        });
      };
      actions.append(take, remove);
      row.append(meta, actions);
      rows.push(row);
    }
    list.replaceChildren(...rows);
    recordNote.textContent = rows.length ? '板载 ' + rows.length + ' 条' : '小板上暂无记录。';
  }

  async function verifyRecord(index, expected) {
    const current = await header(index);
    if (current.frames === expected.frames && current.duration === expected.duration && current.reason === expected.reason) return true;
    await refreshRecords();
    recordNote.textContent = '记录已变化，请重新选择。';
    return false;
  }

  async function exportRecord(index, item) {
    if (!await verifyRecord(index, item)) return;
    const lines = ['t_us,ax_g,ay_g,az_g,gx_dps,gy_dps,gz_dps'];
    let lastTimestamp = -1;
    let batchSize = 4;
    let lastProgress = -Infinity;
    const append = reply => {
      const timestamp = reply.getUint32(4, true);
      if (timestamp <= lastTimestamp) throw new Error('原始数据时间戳顺序异常');
      lastTimestamp = timestamp;
      const row = [timestamp];
      for (let axis = 0; axis < 6; axis++) {
        row.push((reply.getInt16(8 + axis * 2, true) * (axis < 3 ? 0.000488 : 0.07)).toFixed(6));
      }
      lines.push(row.join(','));
    };
    for (let frame = 0; frame < item.frames; ) {
      if (Date.now() - lastProgress >= 250) {
        lastProgress = Date.now();
        recordNote.textContent = (batchSize === 1 ? '逐帧取回 ' : '正在取回 ') + frame + ' / ' + item.frames + ' 帧';
      }
      const count = Math.min(batchSize, item.frames - frame);
      const replies = await exchange('R', index, frame, count);
      if (count > 1 && replies.includes(undefined)) {
        batchSize = 1;
        lastProgress = -Infinity;
      }
      for (let i = 0; i < count; i++, frame++) {
        const reply = replies[i] ?? (await exchange('R', index, frame))[0];
        if (reply.getUint8(0) !== 0x44) throw new Error('小板没有返回第 ' + (frame + 1) + ' 帧');
        append(reply);
      }
    }
    if (lastTimestamp !== item.duration) throw new Error('末帧时间与记录头不一致，本次未保存');
    if (csvUrl) URL.revokeObjectURL(csvUrl);
    csvFile = new File([lines.join('\n') + '\n'], 'xiao-record-' + (index + 1) + '-' + Date.now() + '.csv', { type: 'text/csv' });
    csvUrl = URL.createObjectURL(csvFile);
    download.href = csvUrl;
    download.download = csvFile.name;
    share.hidden = !navigator.canShare?.({ files: [csvFile] });
    exportPanel.hidden = false;
    recordNote.textContent = '已取回 ' + item.frames + ' 帧，点「下载 CSV」保存。';
  }

  share.onclick = async () => {
    try { await navigator.share({ files: [csvFile] }); }
    catch (error) {
      if (error.name !== 'AbortError') recordNote.textContent = '未能打开分享，可以点「下载 CSV」。';
    }
  };

  async function run(action) {
    if (busy) return;
    busy = true;
    clearTimeout(timer);
    render();
    try {
      await action();
    } catch (error) {
      device?.gatt?.disconnect();
      disconnect();
      status.textContent = error.name === 'NotFoundError' ? '未选中小板，可以重新连接。' :
        '未能确认操作：' + error.message + '。请重新连接查看小板状态。';
    } finally {
      busy = false;
      render();
      if (board?.active) timer = setTimeout(() => run(readState), 1200);
    }
  }

  connect.onclick = () => run(async () => {
    status.textContent = '正在连接小板…';
    device = await navigator.bluetooth.requestDevice({ filters: [{ name: 'taiqiu-xiao', services: [service] }] });
    device.addEventListener('gattserverdisconnected', disconnect);
    const gatt = await device.gatt.connect();
    const uart = await gatt.getPrimaryService(service);
    tx = await uart.getCharacteristic(txId);
    rx = await uart.getCharacteristic(rxId);
    tx.addEventListener('characteristicvaluechanged', onPacket);
    await tx.startNotifications();
    await readState();
    await refreshRecords();
  });

  start.onclick = () => run(async () => {
    const reply = await request('S');
    if (reply.getUint8(2) === 0) slot = reply.getUint8(3);
    await readState();
    if (reply.getUint8(2) !== 0) status.textContent = '小板未开始新录制，请检查剩余空间。';
  });

  stop.onclick = () => run(async () => {
    const reply = await request('E');
    if (reply.getUint8(2) === 0) {
      slot = undefined;
      board.active = false;
      status.textContent = '已保存到小板 · 记录槽 ' + (reply.getUint8(3) + 1);
      await readState(true);
      await refreshRecords();
    } else {
      const knownSlot = slot !== undefined;
      await readState();
      if (!knownSlot || board.active) status.textContent = '小板未确认保存，请核对小板上的记录。';
    }
  });
  refresh.onclick = () => run(async () => { await readState(true); await refreshRecords(); });

  if (!navigator.bluetooth) status.textContent = 'iPhone 请用 Bluefy 打开此 HTTPS 页面。';
  render();
})();
