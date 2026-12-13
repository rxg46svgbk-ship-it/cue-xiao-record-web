(() => {
  'use strict';

  const service = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
  const rxId = '6e400002-b5a3-f393-e0a9-e50e24dcca9e';
  const txId = '6e400003-b5a3-f393-e0a9-e50e24dcca9e';
  const connect = document.getElementById('connect');
  const start = document.getElementById('start');
  const stop = document.getElementById('stop');
  const status = document.getElementById('status');

  let device;
  let rx;
  let tx;
  let pending;
  let busy = false;
  let board;
  let slot;
  let timer;

  function render() {
    connect.hidden = Boolean(board);
    connect.disabled = busy || !navigator.bluetooth;
    start.disabled = busy || !board?.ready || board.active;
    stop.disabled = busy || !board?.active;
  }

  function onPacket(event) {
    const data = event.target.value;
    if (pending && data?.byteLength >= 20 && data.getUint8(0) === 0x52 &&
        data.getUint8(1) === pending.code) pending.finish(null, data);
  }

  function request(op, index = 0) {
    const code = op.charCodeAt(0);
    const packet = Uint8Array.of(code, index, 0, 0);
    return new Promise((resolve, reject) => {
      const finish = (error, result) => {
        clearTimeout(timeout);
        pending = undefined;
        if (error) reject(error);
        else resolve(result);
      };
      const timeout = setTimeout(() => finish(new Error('小板回复超时')), 4500);
      pending = { code, finish };
      Promise.resolve().then(() => rx.writeValueWithResponse ?
        rx.writeValueWithResponse(packet) : rx.writeValue(packet)).catch(error => {
        if (pending?.finish === finish) finish(error);
      });
    });
  }

  function disconnect() {
    clearTimeout(timer);
    pending?.finish(new Error('蓝牙已断开'));
    tx?.removeEventListener('characteristicvaluechanged', onPacket);
    device?.removeEventListener('gattserverdisconnected', disconnect);
    rx = tx = board = device = undefined;
    slot = undefined;
    status.textContent = '蓝牙已断开。重新连接可查看录制状态。';
    render();
  }

  async function readState() {
    const info = await request('I');
    if (info.getUint8(2) !== 0) throw new Error('小板状态读取失败');
    const flags = info.getUint8(4);
    board = { active: Boolean(flags & 2), ready: (flags & 13) === 5 };
    if (board.active) {
      status.textContent = '正在录制 · ' + info.getUint32(8, true) + ' 帧';
      return;
    }
    if (slot !== undefined) {
      const saved = await request('L', slot);
      slot = undefined;
      if (saved.getUint8(2) === 0 && saved.getUint32(4, true) > 0 && saved.getUint8(12) === 2) {
        status.textContent = '空间已满，小板已自动保存。';
        return;
      }
      status.textContent = '录制已停止，请核对小板上的记录。';
      return;
    }
    status.textContent = board.ready ? '小板已连接，可以录制。' :
      (flags & 8) ? '小板正在待机，请先唤醒。' : '小板存储或传感器未就绪。';
  }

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
    } else {
      const knownSlot = slot !== undefined;
      await readState();
      if (!knownSlot || board.active) status.textContent = '小板未确认保存，请核对小板上的记录。';
    }
  });

  if (!navigator.bluetooth) status.textContent = 'iPhone 请用 Bluefy 打开此 HTTPS 页面。';
  render();
})();
