import ConnectionMgr from '@/managers/connectionmgr';
import { ConnectionType } from '@/utils/types';
import Connection, { ConnectionState } from '@connections/connection';
import TableMgr from '@/managers/tablemgr';
import AppMgr, { EventType } from '@/managers/appmgr';
import {
    bluetoothRequestFilters,
    getRememberedXrp,
    matchPermittedBluetoothDevice,
    saveRememberedBleDeviceId,
} from '@/utils/rememberedxrp';

export type BluetoothConnectOptions = {
    xrpId?: string;
    showAll?: boolean;
};

/**
 * BluetoothConnection class
 *
 * This class is responsible for establish a bluetooth connection with the XRP Robot
 */
export class BluetoothConnection extends Connection {
    //bluetooth information
    private bleDevice: BluetoothDevice | undefined;
    private btService: BluetoothRemoteGATTService | undefined;
    private bleReader: BluetoothRemoteGATTCharacteristic | undefined;
    private bleWriter: BluetoothRemoteGATTCharacteristic | undefined;
    private bleDataReader: BluetoothRemoteGATTCharacteristic | undefined;
    private bleDataWriter: BluetoothRemoteGATTCharacteristic | undefined;

    // UUIDs for standard NORDIC UART service and characteristics
    private readonly UART_SERVICE_UUID: string = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
    private readonly TX_CHARACTERISTIC_UUID: string = '6e400002-b5a3-f393-e0a9-e50e24dcca9e';
    private readonly RX_CHARACTERISTIC_UUID: string = '6e400003-b5a3-f393-e0a9-e50e24dcca9e';
    private readonly DATA_TX_CHARACTERISTIC_UUID: string = '92ae6088-f24d-4360-b1b1-a432a8ed36ff';
    private readonly DATA_RX_CHARACTERISTIC_UUID: string = '92ae6088-f24d-4360-b1b1-a432a8ed36fe';

    //private bleDisconnectTime: number = 0;

    // bluetooth data
    private bleData: Uint8Array | null = null;
    private bleDataResolveFunc: ((value: Uint8Array) => void) | null = null;
    private ble2Data: Uint8Array | null = null;
    private ble2DataResolveFunc: ((value: Uint8Array) => void) | null = null;

    // Fast file read (readFileFast): the XRP sends the file as XPP packets on
    // the data characteristic, and we ack them there. See readFileFast.
    private static readonly XPP_FILE_DATA = 0x7e; // XRP -> browser: [run seq_lo seq_hi data...]
    private static readonly XPP_FILE_ACK = 0x7f;  // browser -> XRP: [count_lo count_hi]
    private static readonly XPP_FILE_SIZE = 0x7b; // XRP -> browser, before the data: [run size (4 bytes, low first)]
    private static readonly FILE_WINDOW = 32;     // packets the XRP may send ahead of our ack
    private static readonly FILE_CHUNK = 235;     // data bytes per packet: 244 B notification = 1 LL packet
    // Sends the file's size (for the progress dialog), then the file (see
    // readFileFast). Defined once per raw
    // REPL session; __xf(path, run) then does a read. The file goes out as
    // AA 55 7E len [run seq_lo seq_hi data] 55 AA, at most FILE_WINDOW packets
    // ahead of the ack (AA 55 7F 02 cnt_lo cnt_hi 55 AA). If the ack doesn't
    // move for 2 s it sends just the first unacked packet again (a lost
    // packet or a lost ack: either way we answer with an ack); gives up after
    // 3 tries without progress. Never resend a whole window: the originals
    // are usually still queued in the XRP's BLE stack, and a second window on
    // top of them can wedge the XRP's BLE until it is power-cycled. Prints
    // FASTREAD once everything is acked, and puts the dashboard's data
    // callback back.
    private static readonly FILE_HELPER =
        'def __xf(p,r):\n' +
        ' import time,ble.blerepl as m\n' +
        ' u=m.uart;A=[0]\n' +
        ' def c(d):\n' +
        '  if len(d)>5 and d[2]==' + BluetoothConnection.XPP_FILE_ACK + ':A[0]=d[4]|d[5]<<8\n' +
        ' g=u._data_callback;u.set_data_callback(c);s=0;a=0;R=0;n=1\n' +
        ' try:\n' +
        "  with open(p,'rb') as f:\n" +
        '   b=bytearray(' + (BluetoothConnection.FILE_CHUNK + 9) + ");v=memoryview(b);b[0:3]=b'\\xaaU~';b[4]=r\n" +
        '   def S(i):\n' +
        '    k=f.readinto(v[7:' + (BluetoothConnection.FILE_CHUNK + 7) + '])\n' +
        "    if k:b[3]=k+3;b[5]=i&255;b[6]=i>>8;b[7+k:9+k]=b'U\\xaa';u.write_data(v[:k+9])\n" +
        '    return k\n' +
        '   z=f.seek(0,2);f.seek(0)\n' +
        '   u.write_data(bytes([170,85,' + BluetoothConnection.XPP_FILE_SIZE + ',5,r,z&255,z>>8&255,z>>16&255,z>>24&255,85,170]))\n' +
        '   t=time.ticks_ms()\n' +
        '   while 1:\n' +
        '    if A[0]>a:a=A[0];t=time.ticks_ms();R=0\n' +
        '    if n and s-a<' + BluetoothConnection.FILE_WINDOW + ':\n' +
        '     n=S(s)\n' +
        '     if n:s+=1\n' +
        '     continue\n' +
        '    if a>=s:break\n' +
        '    if time.ticks_diff(time.ticks_ms(),t)>2000:\n' +
        "     R+=1\n     if R>3:raise OSError('no ack')\n" +
        '     f.seek(a*' + BluetoothConnection.FILE_CHUNK + ');S(a);f.seek(s*' + BluetoothConnection.FILE_CHUNK + ');t=time.ticks_ms()\n' +
        '    time.sleep_ms(1)\n' +
        ' finally:u._data_callback=g\n' +
        " print('FASTREAD',s,R)\n";

    // Fast file write (writeFileFast): the browser sends the file as XPP packets
    // on the data characteristic, the XRP answers with status packets there.
    private static readonly XPP_WRITE_DATA = 0x7d;   // browser -> XRP: [run seq_lo seq_hi data...]
    private static readonly XPP_WRITE_STATUS = 0x7c; // XRP -> browser: [run cnt_lo cnt_hi mtu_lo mtu_hi]
    private static readonly WRITE_WINDOW = 16; // packets we may send ahead of the XRP's count (~4 KB of its RAM)
    private static readonly WRITE_CHUNK = 238; // data bytes per packet: two packets (494 B) = 2 LL packets
    // __xw(path, run, size): receive size bytes and write them to path. The
    // data characteristic only holds 20 bytes per write until it gets a bigger
    // buffer. Incoming writes are only queued in the BLE callback; the flash
    // writes happen in the main loop. A status packet goes out at the start
    // ("ready"), after each write handled, and every second without data (a
    // lost one is repeated); gives up after 5 s without data. Prints
    // FASTWRITE <bytes> <crc32> once the file is closed.
    private static readonly WRITE_HELPER =
        'def __xw(p,r,z):\n' +
        ' import time,binascii,ble.blerepl as m\n' +
        ' u=m.uart;u._ble.gatts_set_buffer(u._data_rx_handle,512)\n' +
        ' g=u._data_callback;Q=[];u.set_data_callback(Q.append);n=0;y=0;C=0;R=0\n' +
        " b=bytearray(b'\\xaaU|\\x05\\0\\0\\0\\0\\0U\\xaa');b[4]=r;b[7]=u.mtu&255;b[8]=u.mtu>>8\n" +
        ' try:\n' +
        "  with open(p,'wb') as f:\n" +
        '   u.write_data(b);t=time.ticks_ms()\n' +
        '   while y<z:\n' +
        '    if Q:\n' +
        '     d=memoryview(Q.pop(0));i=0\n' +
        '     while i+9<=len(d):\n' +
        '      e=i+4+d[i+3]\n' +
        '      if d[i+2]==' + BluetoothConnection.XPP_WRITE_DATA + ' and d[i+4]==r and d[i+5]|d[i+6]<<8==n and e+2<=len(d):\n' +
        '       f.write(d[i+7:e]);C=binascii.crc32(d[i+7:e],C);y+=e-i-7;n+=1;R=0\n' +
        '      i=e+2\n' +
        '    elif time.ticks_diff(time.ticks_ms(),t)>1000:\n' +
        "     R+=1\n     if R>5:raise OSError('no data')\n" +
        '    else:\n' +
        '     time.sleep_ms(1);continue\n' +
        '    b[5]=n&255;b[6]=n>>8;u.write_data(b);t=time.ticks_ms()\n' +
        ' finally:u._data_callback=g\n' +
        " print('FASTWRITE',y,C&0xffffffff)\n";
    private writeHelperLoaded = false; // __xw is defined on the XRP (as far as we know)
    private writeStatusSink: ((packet: Uint8Array) => void) | null = null;
    private writeRun = 0;

    private fileHelperLoaded = false; // __xf is defined on the XRP (as far as we know)
    private fileSink: ((packet: Uint8Array) => void) | null = null;
    private fileRun = 0;

    private readonly BLE_STOP_MSG = '##XRPSTOP##';
    // Ctrl-C stop: give up and send BLE_STOP_MSG after this long. Measured on
    // XRP-8ae2d / XRP-cd040 (XRP-BLE-Device docs/ctrl-c-over-ble.md): most
    // stops take ~0.2-0.5 s, busy timer programs up to ~4 s.
    private readonly CTRL_C_TIMEOUT_MS = 5000;
    private readonly CTRL_C_RESEND_MS = 300;
    private rxTail: string = '';
    private readonly rxDecoder = new TextDecoder();
    private reconnectSuccess: boolean = true;
    private readWorkerRunning: boolean = false;
    private lastConnectCancelled: boolean = false;
    private reconnectInProgress: boolean = false;
    // USB has taken the REPL; gattserverdisconnected must not auto-reconnect.
    private handoffToUsb: boolean = false;
    private readonly gattDisconnectedHandler = () => {
        void this.disconnect();
    };

    // Devices the user has already picked in this page session, keyed by XRP id.
    // navigator.bluetooth.getDevices() is behind a Chrome flag, so holding the
    // BluetoothDevice is the only way to reconnect without the chooser.
    private permittedDevices: Map<string, BluetoothDevice> = new Map();

    private Table: TableMgr | undefined = undefined;

    constructor(connMgr: ConnectionMgr) {
        super();
        this.connMgr = connMgr;
        if (this.joyStick) this.joyStick.writeToDevice = this.writeToDataDevice.bind(this);
        this.Table = new TableMgr();
    }

    /**
     * connectWithTimeout - try to reconnect with timeout
     * @param device
     * @param timeoutMs
     * @returns
     */
    private connectWithTimeout(
        device: BluetoothDevice,
        timeoutMs: number,
    ): Promise<BluetoothRemoteGATTServer> {
        return new Promise((resolve, reject) => {
            const timeoutId = setTimeout(() => {
                reject(new Error('Connection timed out'));
            }, timeoutMs);

            if (device.gatt?.connected) {
                device.gatt!.disconnect();
            }
            device
                .gatt!.connect()
                .then((server) => {
                    clearTimeout(timeoutId);
                    resolve(server);
                })
                .catch((err) => {
                    clearTimeout(timeoutId);
                    reject(err);
                });
        });
    }

    /**
     * startBLEData
     */
    startBLEData() {
        // Set up the event listener for the RX characteristic
        this.bleReader!.addEventListener('characteristicvaluechanged', (event) => {
            const charEvent = event as Event & { target: BluetoothRemoteGATTCharacteristic };
            const value = charEvent.target.value;
            //if(this.DEBUG_CONSOLE_ON) this.connLogger.debug(this.TEXT_DECODER.decode(value));
            if (this.bleData == null) {
                this.bleData = new Uint8Array(value!.buffer); //just in case the resolve is not ready
            } else {
                this.bleData = this.concatUint8Arrays(this.bleData, new Uint8Array(value!.buffer));
            }
            if (this.bleDataResolveFunc) {
                this.bleDataResolveFunc(this.bleData);
                this.bleDataResolveFunc = null;
                this.bleData = new Uint8Array(0);
            }
            //let str = arrayBufferToString(value.buffer); // Convert ArrayBuffer to string
            //resolve(new Uint8Array(value.buffer)); // Resolve the promise with the received string
        });
        // Optional: Reject the promise on some condition, e.g., timeout or error

        if (this.bleDataReader != undefined) {
            this.bleDataReader!.addEventListener('characteristicvaluechanged', (event) => {
                const charEvent = event as Event & { target: BluetoothRemoteGATTCharacteristic };
                const value = charEvent.target.value;
                //if(this.DEBUG_CONSOLE_ON) this.connLogger.debug(this.TEXT_DECODER.decode(value));
                if (this.ble2Data == null) {
                    this.ble2Data = new Uint8Array(value!.buffer); //just in case the resolve is not ready
                } else {
                    this.ble2Data = this.concatUint8Arrays(
                        this.ble2Data,
                        new Uint8Array(value!.buffer),
                    );
                }
                if (this.ble2DataResolveFunc) {
                    this.ble2DataResolveFunc(this.ble2Data);
                    this.ble2DataResolveFunc = null;
                    this.ble2Data = new Uint8Array(0);
                }
                //let str = arrayBufferToString(value.buffer); // Convert ArrayBuffer to string
                //resolve(new Uint8Array(value.buffer)); // Resolve the promise with the received string
            });
        }
    }

    /**
     * getBLEData - received BLE data from XRP Robot
     * @param timeout
     * @returns
     */
    async getBLEData(timeout = 10): Promise<Uint8Array | undefined> {
        return new Promise((resolve) => {
            if (this.bleData != null && this.bleData?.length > 0) {
                const data = this.bleData;
                this.bleData = null;
                resolve(data);
                // Don't also install a resolver: data arriving before the next
                // call would be handed to this already-settled promise and lost.
                return;
            }
            const timeoutId = setTimeout(() => {
                this.bleDataResolveFunc = null; // Clear reference
                resolve(undefined);
            }, timeout);

            this.bleDataResolveFunc = (data) => {
                clearTimeout(timeoutId); // Prevent timeout from resolving
                resolve(data);
            };
        });
    }

    /**
     * get2BLEData - received BLE data from the bleDataReader from XRP Robot
     * @param timeout
     * @returns
     */
    async get2BLEData(timeout = 10): Promise<Uint8Array | undefined> {
        return new Promise((resolve) => {
            if (this.ble2Data != null && this.ble2Data?.length > 0) {
                const data = this.ble2Data;
                this.ble2Data = null;
                resolve(data);
                // Don't also install a resolver: data arriving before the next
                // call would be handed to this already-settled promise and lost.
                return;
            }
            const timeoutId = setTimeout(() => {
                this.ble2DataResolveFunc = null; // Clear reference
                resolve(undefined);
            }, timeout);

            this.ble2DataResolveFunc = (data) => {
                clearTimeout(timeoutId); // Prevent timeout from resolving
                resolve(data);
            };
        });
    }

    /**
     * readWorker - this worker read data from the XRP robot
     */
    async readWorker() {
        while (this.connectionStates === ConnectionState.Connected) {
            this.readWorkerRunning = true;
            this.startBLEData();
            try {
                while (true) {
                    let values: Uint8Array | undefined = undefined;
                    values = await this.getBLEData();
                    this.readData(values);

                    let valuesD: Uint8Array | undefined = undefined;
                    if (this.bleDataReader != undefined) {
                        valuesD = await this.get2BLEData();
                        if (valuesD != undefined) {
                            // Extract complete XPP packets and only process those
                            // Note: regularData is ignored since bleDataReader only receives XPP packets
                            const { packets } = this.extractCompleteXPPPackets(valuesD);
                            for (const packet of packets) {
                                this.processXPPPacket(packet, this.Table);
                            }
                        }
                    }
                }
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
            } catch (err: any) {
                throw new Error('read work exception: ' + err.message);
            }
        }
    }

    private detachGattDisconnectHandler(device?: BluetoothDevice): void {
        device?.removeEventListener('gattserverdisconnected', this.gattDisconnectedHandler);
    }

    private attachGattDisconnectHandler(device: BluetoothDevice): void {
        this.detachGattDisconnectHandler(device);
        device.addEventListener('gattserverdisconnected', this.gattDisconnectedHandler);
    }

    /**
     * Shared USB-handoff teardown: drop characteristics and disconnect GATT
     * without auto-reconnect. Do not hide the connecting spinner — USB owns
     * it through openPort / connectCallback (emitting HIDE here closed the
     * USB spinner on cable autoconnect).
     */
    private tearDownForUsbHandoff(reason: string): void {
        this.connLogger.info(reason);
        this.connectionStates = ConnectionState.Disconnected;
        this.bleWriter = undefined;
        this.bleReader = undefined;
        this.bleDataWriter = undefined;
        this.bleDataReader = undefined;
        try {
            this.detachGattDisconnectHandler(this.bleDevice);
            if (this.bleDevice?.gatt?.connected) {
                this.bleDevice.gatt.disconnect();
            }
        } catch (error) {
            this.connLogger.debug(error);
        }
    }

    /**
     * Drop GATT if USB already claimed the REPL. Used to abort an in-flight
     * BLE connect or reconnect that finished after the cable was plugged in.
     */
    private abortIfUsbHandoff(): boolean {
        if (!this.handoffToUsb) {
            return false;
        }
        this.tearDownForUsbHandoff('Aborting BLE after USB handoff');
        return true;
    }

    /**
     * onConnected
     */
    private async onConnected() {
        if (this.abortIfUsbHandoff()) {
            return;
        }
        this.connectionStates = ConnectionState.Connected;
        this.lastProgramRan = undefined;
        if (this.connMgr) {
            this.connMgr?.connectCallback(this.connectionStates, ConnectionType.BLUETOOTH);
        }
        if (!this.readWorkerRunning) {
            // if the read worker is not running then restart it
            this.readWorker();
        } else {
            this.startBLEData(); // the readers may have been updated so start them again
        }
        //await this.getToNormal();
    }

    /**
     * onDisconnected
     */
    private onDisconnected() {
        this.connectionStates = ConnectionState.Disconnected;
        if (this.connLogger) {
            //BUGBUG: why is this dependent on the connLogger?
            this.connMgr?.connectCallback(this.connectionStates, ConnectionType.BLUETOOTH);
        }
    }

    /**
     * isConnected - query connection status
     */
    isConnected(): boolean {
        return this.connectionStates === ConnectionState.Connected;
    }

    public getDeviceId(): string | undefined {
        return this.bleDevice?.id;
    }

    public wasLastConnectCancelled(): boolean {
        return this.lastConnectCancelled;
    }

    /**
     * rememberPermittedDevice - cache a user-picked device for this page session
     */
    private rememberPermittedDevice(xrpId: string | undefined, device: BluetoothDevice): void {
        const key = xrpId ?? this.xrpIdFromDeviceName(device.name);
        if (key) {
            this.permittedDevices.set(key.toLowerCase(), device);
        }
        // Only the default robot's device id is persisted; pairing with any
        // other XRP must not repoint the stored default.
        const remembered = getRememberedXrp();
        if (key && remembered?.xrpId.toLowerCase() === key.toLowerCase()) {
            saveRememberedBleDeviceId(device.id);
        }
    }

    private xrpIdFromDeviceName(name: string | null | undefined): string | undefined {
        const match = /^XRP-(.+)$/i.exec(name ?? '');
        return match ? match[1] : undefined;
    }

    /**
     * hasPermittedDevice - can we connect to this robot without the chooser?
     */
    public hasPermittedDevice(xrpId: string): boolean {
        return this.permittedDevices.has(xrpId.toLowerCase());
    }

    /**
     * findKnownDevice - previously permitted robot; never opens the OS chooser.
     */
    private async findKnownDevice(xrpId: string): Promise<BluetoothDevice | undefined> {
        const cached = this.permittedDevices.get(xrpId.toLowerCase());
        if (cached) {
            this.connLogger.info(`Reusing permitted device from this session: ${cached.id}`);
            return cached;
        }
        // getDevices() only exists behind chrome://flags/#enable-experimental-web-platform-features.
        if (!navigator.bluetooth || typeof navigator.bluetooth.getDevices !== 'function') {
            this.connLogger.info(
                'navigator.bluetooth.getDevices() unavailable; the chooser is required once per page load',
            );
            return undefined;
        }
        const remembered = getRememberedXrp();
        try {
            let devices = await navigator.bluetooth.getDevices();
            this.connLogger.info(
                `getDevices: ${devices.length} permitted, names=${devices.map((d) => d.name || '(none)').join(',')}`,
            );
            const matchOptions = { xrpId, bleDeviceId: remembered?.bleDeviceId };
            let known = matchPermittedBluetoothDevice(devices, matchOptions);
            if (!known && devices.length > 0) {
                // Kept short: the chooser fallback still needs the click's
                // transient user activation, which expires after a few seconds.
                await this.refreshAdvertisedNames(devices, 1500);
                devices = await navigator.bluetooth.getDevices();
                known = matchPermittedBluetoothDevice(devices, matchOptions);
            }
            if (known) {
                this.rememberPermittedDevice(xrpId, known);
            }
            return known;
        } catch (error) {
            this.connLogger.debug(error);
            return undefined;
        }
    }

    /**
     * Chrome often leaves BluetoothDevice.name empty until advertisements are watched.
     */
    private async refreshAdvertisedNames(
        devices: BluetoothDevice[],
        timeoutMs: number,
    ): Promise<void> {
        const watchable = devices.filter(
            (device) => typeof device.watchAdvertisements === 'function',
        );
        if (watchable.length === 0) {
            return;
        }
        await Promise.race([
            Promise.all(
                watchable.map(
                    (device) =>
                        new Promise<void>((resolve) => {
                            const timer = window.setTimeout(() => resolve(), timeoutMs);
                            const onAd = () => {
                                window.clearTimeout(timer);
                                resolve();
                            };
                            device.addEventListener('advertisementreceived', onAd);
                            device.watchAdvertisements().catch(() => {
                                window.clearTimeout(timer);
                                resolve();
                            });
                        }),
                ),
            ),
            new Promise<void>((resolve) => {
                window.setTimeout(resolve, timeoutMs);
            }),
        ]);
    }

    /**
     * resolveDevice - pick a BLE device with getDevices() or the OS chooser.
     * Must run in a user-gesture stack when the chooser is needed.
     */
    public async resolveDevice(
        options?: BluetoothConnectOptions,
    ): Promise<BluetoothDevice | undefined> {
        this.lastConnectCancelled = false;
        const useExact = Boolean(options?.xrpId) && !options?.showAll;

        if (useExact && options?.xrpId) {
            const known = await this.findKnownDevice(options.xrpId);
            if (known) {
                this.connLogger.info(
                    `Using permitted device ${known.id} (${known.name ?? 'unnamed'})`,
                );
                return known;
            }
        }

        try {
            const device = await navigator.bluetooth.requestDevice({
                filters: bluetoothRequestFilters(options),
                optionalServices: [this.UART_SERVICE_UUID],
            });
            this.rememberPermittedDevice(options?.xrpId, device);
            return device;
        } catch (error) {
            this.lastConnectCancelled = true;
            this.connLogger.info(error);
            return undefined;
        }
    }

    /**
     * connectToDevice - GATT setup for an already-chosen BluetoothDevice
     */
    public async connectToDevice(device: BluetoothDevice): Promise<boolean> {
        this.lastConnectCancelled = false;
        this.handoffToUsb = false;
        this.reconnectSuccess = true;
        this.reconnectInProgress = false;
        this.connectionStates = ConnectionState.Busy;
        // A new connect may be to a different XRP, or the same one with
        // updated BLE code, so forget what the last one supported until
        // getVersionInfo checks again (undefined = try Ctrl-C first). The
        // reconnect after a ##XRPSTOP## reboot doesn't come through here and
        // keeps the value: it's the same XRP.
        this.ctrlCStopVersion = undefined;
        this.fileHelperLoaded = false;
        this.writeHelperLoaded = false;
        this.detachGattDisconnectHandler(this.bleDevice);
        this.bleDevice = device;
        this.rememberPermittedDevice(undefined, device);
        this.connLogger.info('Connecting to device...');
        AppMgr.getInstance().emit(EventType.EVENT_SHOW_SPINNER_CONNECTING, 'connecting-bluetooth');

        try {
            const servers = await this.connectWithTimeout(device, 10000);
            if (this.abortIfUsbHandoff()) {
                return false;
            }
            this.connLogger.info('Getting UART Service...');
            const btService = await servers.getPrimaryService(this.UART_SERVICE_UUID);
            this.btService = btService;
            this.connLogger.info('Getting TX Characteristic...');
            this.bleWriter = await btService.getCharacteristic(this.TX_CHARACTERISTIC_UUID);
            this.connLogger.info('Connected to TX Characteristic');
            this.bleReader = await btService.getCharacteristic(this.RX_CHARACTERISTIC_UUID);
            this.connLogger.info('Connected to RX Characteristic');
            try {
                this.bleDataWriter = await btService.getCharacteristic(
                    this.DATA_TX_CHARACTERISTIC_UUID,
                );
                this.connLogger.info('Connected to DATA TX Characteristic');
                this.bleDataReader = await btService.getCharacteristic(
                    this.DATA_RX_CHARACTERISTIC_UUID,
                );
                this.connLogger.info('Connected to DATA RX Characteristic');
                await this.bleReader.startNotifications();
                await this.bleDataReader.startNotifications();
            } catch (error) {
                const err = error as { code?: number; message?: string };
                if (
                    err.code === 8 &&
                    (err.message?.includes(this.DATA_RX_CHARACTERISTIC_UUID) ||
                        err.message?.includes(this.DATA_TX_CHARACTERISTIC_UUID))
                ) {
                    this.connLogger.info(err.message);
                    await this.bleReader.startNotifications();
                } else {
                    throw error;
                }
            }
            this.attachGattDisconnectHandler(this.bleDevice);
            if (this.abortIfUsbHandoff()) {
                return false;
            }
            this.onConnected();
            this.connLogger.debug('Exiting BLE connect');
            return true;
        } catch (error) {
            if (this.handoffToUsb) {
                // USB connectCallback (or USB openPort failure) hides the spinner.
                this.connLogger.info('BLE connect aborted by USB handoff');
                this.connectionStates = ConnectionState.Disconnected;
                return false;
            }
            this.connLogger.info(error);
            AppMgr.getInstance().emit(
                EventType.EVENT_HIDE_SPINNER_CONNECTING,
                'hide-connection-spinner',
            );
            this.onDisconnected();
            return false;
        }
    }

    /**
     * connect - connecting BLE device. When xrpId is set and showAll is not,
     * tries a previously permitted device then an exact-name picker.
     */
    public async connect(options?: BluetoothConnectOptions): Promise<boolean> {
        this.connLogger.debug('Conneting BLE device');
        this.connectionStates = ConnectionState.Busy;

        const device = await this.resolveDevice(options);
        if (!device) {
            this.connectionStates = ConnectionState.Disconnected;
            return false;
        }
        return await this.connectToDevice(device);
    }

    public async disconnect(): Promise<void> {
        this.connLogger.info('Entering BLE disconnect');
        if (this.reconnectInProgress) {
            this.connLogger.info('BLE reconnect already in progress');
            return;
        }
        //this.bleDisconnectTime = Date.now();
        this.bleWriter = undefined;
        this.bleReader = undefined;
        this.bleDataWriter = undefined;
        this.bleDataReader = undefined;
        this.connectionStates = ConnectionState.Disconnected; // Will stop certain events and break any EOT waiting functions
        //TODO: handle UI state here???
        // if (!this.STOP) { //If they pushed the STOP button then don't make it look disconnected it will be right back
        //     //this.onDisconnect?.();
        //     this.connLogger.debug("bleDisconnect - they didn't press STOP")
        // }
        //this.SPECIAL_FORCE_OUTPUT_FLAG = false;
        //TODO: These are UI states - should we kept in the connection logics?
        // this.RUN_BUSY = false;
        // this.STOP = false;
        if (this.handoffToUsb) {
            this.connLogger.info('BLE reconnect skipped (USB handoff)');
            return;
        }
        await this.reconnect();
    }

    /**
     * Drop the GATT session without reconnecting. USB is taking the REPL.
     * Does not emit Disconnected so the USB handshake can keep the UI and file tree.
     */
    public async closeForUsbHandoff(): Promise<void> {
        const gattConnected = Boolean(this.bleDevice?.gatt?.connected);
        if (this.connectionStates === ConnectionState.Disconnected && !gattConnected) {
            return;
        }
        this.handoffToUsb = true;
        this.reconnectSuccess = false;
        this.tearDownForUsbHandoff('Closing BLE for USB handoff');
    }

    private async reconnect() {
        this.connLogger.info('Entering reconnect');
        if (this.abortIfUsbHandoff()) {
            return;
        }
        if (this.reconnectInProgress) {
            this.connLogger.info('BLE reconnect already running');
            return;
        }
        if (this.connectionStates === ConnectionState.Disconnected) {
            this.reconnectInProgress = true;
            try {
                const server = await this.connectWithTimeout(this.bleDevice!, 10000); //wait for 10seconds to see if it reconnects
                if (this.abortIfUsbHandoff()) {
                    return;
                }
                //const server = await this.BLE_DEVICE.gatt.connect();
                this.btService = await server.getPrimaryService(this.UART_SERVICE_UUID);
                //this.connLogger.debug('Getting TX Characteristic...');
                this.bleWriter = await this.btService.getCharacteristic(
                    this.TX_CHARACTERISTIC_UUID,
                );
                this.bleReader = await this.btService.getCharacteristic(
                    this.RX_CHARACTERISTIC_UUID,
                );

                this.bleDataWriter = await this.btService.getCharacteristic(
                    this.DATA_TX_CHARACTERISTIC_UUID,
                );
                this.bleDataReader = await this.btService.getCharacteristic(
                    this.DATA_RX_CHARACTERISTIC_UUID,
                );

                this.bleReader.startNotifications();
                this.bleDataReader.startNotifications();
                this.attachGattDisconnectHandler(this.bleDevice!);
                await this.onConnected();
                this.reconnectSuccess = true;

                //return true;
                // Perform operations after successful connection
            } catch (error) {
                if (this.handoffToUsb) {
                    this.connLogger.info('BLE reconnect aborted by USB handoff');
                    return;
                }
                if (error instanceof Error) {
                    this.connLogger.debug(`timed out:  ${error.stack ?? error.message}`);
                }
                this.bleDevice = undefined;
                this.onDisconnected();
                //throw new Error('Failed BLE reconnect' + error); TODO: I don't think we want to throw an error here
            } finally {
                this.reconnectInProgress = false;
            }
        }
        this.connLogger.info('Existing reconnect');
    }

    private str2ab(str: string): ArrayBuffer {
        const buf = new ArrayBuffer(str.length);
        const bufView = new Uint8Array(buf);
        for (let i = 0, strLen = str.length; i < strLen; i++) bufView[i] = str.charCodeAt(i);
        return buf;
    }

    /**
     * writeToDevice
     * @param str
     */
    public async writeToDevice(str: string | Uint8Array) {
        this.connLogger.debug('writeToDevice BLE: ' + str);

        try {
            if (typeof str == 'string') {
                //this.connLogger.debug("writing: " + str);
                await this.bleQueue(this.str2ab(str));
            } else {
                //this.connLogger.debug("writing: " + this.TEXT_DECODER.decode(str));
                await this.bleQueue(str as BufferSource);
            }
        } catch (error) {
            this.connLogger.debug(error);
        }
    }

    /**
     * writeToDataDevice
     * @param Uint8Array
     */
    public async writeToDataDevice(data: Uint8Array) {
        this.connLogger.debug('writeToDataDevice BLE: ' + data);

        try {
            //this.connLogger.debug("writing: " + this.TEXT_DECODER.decode(str));
            await this.bleDataWriter?.writeValue(data as BufferSource);
        } catch (error) {
            this.connLogger.debug(error);
        }

        return Promise.resolve(); // Indicate success
    }

    /**
     *  bleQueue - If we haven't come back from the ble.writeValue then the GATT is still busy and we will miss items that are being sent
     * This can be seen if you type very fast in the Shell
     */
    private Queue: Promise<void> = Promise.resolve();
    private async bleQueue(value: BufferSource) {
        this.Queue = this.Queue.then(async () => {
            try {
                await this.bleWriter?.writeValue(value);
            } catch (error) {
                console.error('ble write failed:', error);
            }
        });
    }

    /**
     * queueDataWrite - write to the data characteristic in the same queue as
     * the REPL writes (two GATT writes at once can fail with "GATT operation
     * already in progress"). Resolves true once written.
     */
    private queueDataWrite(value: Uint8Array): Promise<boolean> {
        const done = this.Queue.then(async () => {
            try {
                await this.bleDataWriter?.writeValue(value as BufferSource);
                return true;
            } catch (error) {
                this.connLogger.debug('data write failed: ' + error);
                return false;
            }
        });
        this.Queue = done.then(() => undefined);
        return done;
    }

    /**
     * processXPPPacket - file packets go to readFileFast / writeFileFast, the
     * rest to the dashboard/joystick handlers.
     */
    protected processXPPPacket(packet: Uint8Array, tableMgr?: TableMgr): void {
        if (packet[2] === BluetoothConnection.XPP_FILE_DATA || packet[2] === BluetoothConnection.XPP_FILE_SIZE) {
            this.sideActivity++;
            this.fileSink?.(packet);
            return;
        }
        if (packet[2] === BluetoothConnection.XPP_WRITE_STATUS) {
            this.sideActivity++;
            this.writeStatusSink?.(packet);
            return;
        }
        super.processXPPPacket(packet, tableMgr);
    }

    /**
     * canReadFileFast - the XRP runs the BLE code with the data channel and
     * Ctrl-C support (CTRL_C_STOP >= 1, which readFileFast's script relies on).
     */
    public canReadFileFast(): boolean {
        return (
            this.bleDataReader !== undefined &&
            this.bleDataWriter !== undefined &&
            (this.ctrlCStopVersion ?? 0) >= 1
        );
    }

    /**
     * readFileFast - read a file from the XRP over the data characteristic.
     *
     * Over the REPL, output goes out as indications, each waiting for its
     * confirmation: ~3.9 KB/s at a 30 ms connection interval, ~1.9 KB/s at
     * 60 ms. Notifications on the data characteristic don't wait, so several
     * go out per connection event. Each packet is
     *   AA 55 7E len [run seq_lo seq_hi data(<=235)] 55 AA
     * (244 B, one link-layer packet). We ack with AA 55 7F 02 cnt_lo cnt_hi
     * 55 AA (cnt = packets received in order) and the XRP keeps at most
     * FILE_WINDOW packets unacked: an unthrottled burst can stall the XRP's
     * BLE for good. Measured on RP2040 and RP2350 (XRP-BLE-Device
     * tools/fileread): a 20.5 KB file in ~1.6 s instead of 6-11 s.
     *
     * Leaves the XRP at the raw REPL prompt. Returns null if it didn't work
     * (the caller reads over the REPL instead).
     */
    public async readFileFast(
        filePath: string,
        onProgress?: (fraction: number) => void,
    ): Promise<Uint8Array | null> {
        if (!this.canReadFileFast()) return null;
        const C = BluetoothConnection;
        const run = (this.fileRun = (this.fileRun % 255) + 1);

        const pending = new Map<number, Uint8Array>();
        const chunks: Uint8Array[] = [];
        let inOrder = 0; // packets received in order
        let fileSize = 0; // 0 = not known (yet)
        let acked = 0; // count in the last ack sent
        let ackBusy = false;
        let lastProgress = Date.now();

        let reAck = false; // a resent packet: our last ack may not have arrived
        const sendAck = () => {
            if (ackBusy || (inOrder <= acked && !reAck)) return;
            reAck = false;
            ackBusy = true;
            const prev = acked;
            acked = inOrder;
            const pkt = new Uint8Array([0xaa, 0x55, C.XPP_FILE_ACK, 2, acked & 0xff, acked >> 8, 0x55, 0xaa]);
            this.queueDataWrite(pkt).then((ok) => {
                if (!ok) acked = prev; // send it again
                ackBusy = false;
                sendAck();
            });
        };

        this.fileSink = (p: Uint8Array) => {
            if (p[3] < 3 || p[4] !== run) return; // a packet from an earlier read
            if (p[2] === C.XPP_FILE_SIZE) {
                fileSize = p[5] + p[6] * 0x100 + p[7] * 0x10000 + p[8] * 0x1000000;
                return;
            }
            const seq = p[5] | (p[6] << 8);
            if (seq < inOrder) {
                reAck = true;
                sendAck();
                return;
            }
            pending.set(seq, p.slice(7, 4 + p[3]));
            while (pending.has(inOrder)) {
                chunks.push(pending.get(inOrder)!);
                pending.delete(inOrder);
                inOrder++;
            }
            lastProgress = Date.now();
            sendAck();
            if (fileSize > 0) onProgress?.(Math.min(1, (inOrder * C.FILE_CHUNK) / fileSize));
        };

        // The first read defines __xf in the raw REPL's globals; later reads
        // only send the call (~30 B instead of ~550: script bytes cost ~1 ms
        // each to send over BLE). After a soft reset the call fails with a
        // NameError and we send the definition again.
        const call = '__xf(' + JSON.stringify(filePath) + ',' + run + ')\n';
        try {
            let sent = this.fileHelperLoaded ? call : C.FILE_HELPER + call;
            let lines = (await this.writeUtilityCmdRaw(sent, true, 1)) ?? [];
            if (this.fileHelperLoaded && lines.join('\n').includes('NameError')) {
                sent = C.FILE_HELPER + call;
                lines = (await this.writeUtilityCmdRaw(sent, true, 1)) ?? [];
            }
            const m = /FASTREAD (\d+)/.exec(lines.join('\n'));
            this.fileHelperLoaded = m !== null;
            if (!m) {
                this.connLogger.debug('readFileFast: no result: ' + lines.join('\n'));
                return null;
            }
            const count = Number(m[1]);
            // The REPL reply can overtake the last notifications.
            while (inOrder < count && Date.now() - lastProgress < 2000) {
                await new Promise((resolve) => setTimeout(resolve, 10));
            }
            if (inOrder < count) {
                this.connLogger.debug(`readFileFast: got ${inOrder} of ${count} packets`);
                return null;
            }
            let size = 0;
            for (const c of chunks) size += c.length;
            const data = new Uint8Array(size);
            let off = 0;
            for (const c of chunks) {
                data.set(c, off);
                off += c.length;
            }
            return data;
        } finally {
            this.fileSink = null;
            // let the last ack finish before anything else writes
            const t = Date.now();
            while (ackBusy && Date.now() - t < 1000) {
                await new Promise((resolve) => setTimeout(resolve, 5));
            }
        }
    }

    /**
     * canWriteFileFast - same requirements as canReadFileFast: writeFileFast's
     * script uses the newer BLE code's mtu, and Ctrl-C to stop it.
     */
    public canWriteFileFast(): boolean {
        return this.canReadFileFast();
    }

    private static crc32(data: Uint8Array): number {
        let c = 0xffffffff;
        for (let i = 0; i < data.length; i++) {
            c ^= data[i];
            for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
        }
        return (c ^ 0xffffffff) >>> 0;
    }

    /**
     * writeFileFast - write a file to the XRP over the data characteristic.
     *
     * Every write waits for its response (2 connection events), so the speed
     * depends on the bytes per write: two packets of
     *   AA 55 7D len [run seq_lo seq_hi data(<=238)] 55 AA
     * go in one write when the MTU allows it, instead of the REPL's 250 B.
     * The XRP answers with the number of packets it has written to the file
     * (AA 55 7C 05 run cnt_lo cnt_hi mtu_lo mtu_hi 55 AA) and we stay at most
     * WRITE_WINDOW packets ahead of that. At the end the XRP's size and CRC-32
     * must match.
     *
     * Leaves the XRP at the raw REPL prompt. Returns false if it didn't work
     * (the caller writes the file over the REPL instead).
     */
    public async writeFileFast(
        filePath: string,
        bytes: Uint8Array,
        onProgress?: (fraction: number) => void,
    ): Promise<boolean> {
        const C = BluetoothConnection;
        if (!this.canWriteFileFast()) return false;
        const run = (this.writeRun = (this.writeRun % 255) + 1);

        let mtu = 0; // 0 = no status from the XRP yet
        let written = 0; // packets the XRP has written to the file
        let wake: (() => void) | null = null;
        this.writeStatusSink = (p: Uint8Array) => {
            if (p[3] < 5 || p[4] !== run) return; // from an earlier write
            mtu = p[7] | (p[8] << 8);
            written = Math.max(written, p[5] | (p[6] << 8));
            wake?.();
        };
        // Resolves at the next status, or after ms
        const statusOr = (ms: number) =>
            new Promise<void>((resolve) => {
                const id = setTimeout(resolve, ms);
                wake = () => {
                    clearTimeout(id);
                    resolve();
                };
            });

        const call = '__xw(' + JSON.stringify(filePath) + ',' + run + ',' + bytes.length + ')\n';

        // Runs the script on the XRP and sends the file while it runs.
        const attempt = async (script: string): Promise<string> => {
            let ended = false;
            const output = this.writeUtilityCmdRaw(script, true, 1).then((lines) => {
                ended = true;
                wake?.();
                return (lines ?? []).join('\n');
            });
            while (mtu === 0 && !ended) await statusOr(1000);

            const chunk = Math.min(C.WRITE_CHUNK, mtu - 3 - 9);
            const count = chunk > 0 ? Math.ceil(bytes.length / chunk) : 0;
            // a characteristic value is at most 512 B, whatever the MTU
            const perWrite = Math.max(1, Math.floor(Math.min(mtu - 3, 512) / (chunk + 9)));
            let ok = mtu >= 100 && count <= 0xffff; // else not worth it / can't number the packets
            let next = 0;
            let failures = 0; // in a row, without progress
            let best = 0;
            while (ok && !ended && written < count) {
                if (written > best) {
                    best = written;
                    failures = 0;
                    onProgress?.(best / count);
                }
                if (next < count && next - written < C.WRITE_WINDOW) {
                    const n = Math.min(perWrite, count - next);
                    const buf: number[] = [];
                    for (let s = next; s < next + n; s++) {
                        const d = bytes.subarray(s * chunk, (s + 1) * chunk);
                        buf.push(0xaa, 0x55, C.XPP_WRITE_DATA, d.length + 3, run, s & 0xff, s >> 8, ...d, 0x55, 0xaa);
                    }
                    if (await this.queueDataWrite(new Uint8Array(buf))) {
                        next += n;
                        continue;
                    }
                } else {
                    const before = written;
                    await statusOr(2000);
                    if (written > before || ended) continue;
                }
                // A failed write, or no progress: go back to what the XRP has.
                // (Safe to repeat: it skips packets it already wrote.)
                next = written;
                ok = ++failures <= 3 && this.connectionStates === ConnectionState.Connected;
            }
            if (!ok && !ended) await this.writeToDevice('\x03'); // Ctrl-C: stop __xw
            return await output;
        };

        try {
            let out = await attempt(this.writeHelperLoaded ? call : C.WRITE_HELPER + call);
            if (this.writeHelperLoaded && out.includes('NameError')) {
                out = await attempt(C.WRITE_HELPER + call); // gone after a soft reset
            }
            const m = /FASTWRITE (\d+) (\d+)/.exec(out);
            this.writeHelperLoaded = m !== null;
            if (!m || Number(m[1]) !== bytes.length || Number(m[2]) !== C.crc32(bytes)) {
                this.connLogger.debug('writeFileFast failed: ' + out);
                return false;
            }
            onProgress?.(1);
            return true;
        } finally {
            this.writeStatusSink = null;
        }
    }

    /**
     * readData - also keep the last few hundred characters received, so
     * stopWithCtrlC can watch for the REPL prompt without touching the
     * startReaduntil/haltUntilRead state that goCommand is using at the same time.
     */
    protected readData(values: Uint8Array | undefined = undefined) {
        if (values && values.length > 0) {
            this.rxTail = (this.rxTail + this.rxDecoder.decode(values)).slice(-256);
        }
        super.readData(values);
    }

    /**
     * stopWithCtrlC - stop a running program by sending Ctrl-C, like USB does.
     * Needs Ctrl-C support in the XRP's BLE code (CTRL_C_STOP in blerepl.py).
     * Keeps sending Ctrl-C until a REPL prompt shows up: a program whose timer
     * callbacks keep the CPU busy can take a few tries (and up to ~4 s). The
     * repeats can't cut the clean-up short: main.py's finally turns Ctrl-C off.
     * @returns true if the XRP got back to a REPL prompt within CTRL_C_TIMEOUT_MS
     */
    private async stopWithCtrlC(): Promise<boolean> {
        this.rxTail = '';
        const start = Date.now();
        while (
            Date.now() - start < this.CTRL_C_TIMEOUT_MS &&
            this.connectionStates === ConnectionState.Connected
        ) {
            // Ctrl-C alone: a '\r' first would also end an input() the program
            // is waiting in, and the Ctrl-C would then land in its finally.
            await this.writeToDevice('\x03');
            const sent = Date.now();
            while (Date.now() - sent < this.CTRL_C_RESEND_MS) {
                // Friendly prompt, the raw REPL banner, or the raw REPL's
                // end-of-command prompt ("\x04>"): the program is over.
                if (
                    this.rxTail.includes('>>> ') ||
                    this.rxTail.includes('raw REPL; CTRL-B to exit') ||
                    this.rxTail.includes('\x04>')
                ) {
                    this.connLogger.info(`BLE Ctrl-C stop took ${Date.now() - start} ms`);
                    return true;
                }
                await new Promise((resolve) => setTimeout(resolve, 20));
            }
        }
        this.connLogger.info('BLE Ctrl-C stop timed out');
        return false;
    }

    public async getToREPL(): Promise<boolean> {
        this.connLogger.info('BLE getToREPL');

        // STOP pressed while a program runs: stop it with Ctrl-C straight away
        // (no prompt check; we know a program is running). This must be set
        // before the first await, so goCommand sees it and waits for us instead
        // of sending its own Ctrl-Cs.
        if (this.stopRequested() && this.reconnectSuccess && this.ctrlCStopVersion !== 0) {
            this.stopInProgress = this.stopWithCtrlC();
            if (await this.stopInProgress) {
                return true;
            }
            return this.stopWithReboot();
        }

        if (await this.checkPrompt()) {
            //this.connLogger.info("BLE getToREPL: checkPrompt succeeded");
            return true;
        }

        if (!this.reconnectSuccess) {
            //this.connLogger.info("BLE getToREPL: leaving nothing done");
            return false;
        }

        // Try Ctrl-C first unless we know this XRP's BLE code can't take it
        // (0 = older firmware; undefined = not checked yet, so try).
        if (this.ctrlCStopVersion !== 0 && (await this.stopWithCtrlC())) {
            return true;
        }

        return this.stopWithReboot();
    }

    // Fallback: BLE_STOP_MSG, this causes the XRP to reboot so we need to wait for reconnect to complete.
    // Return false so the caller does not treat the connection as finished (and dismiss the
    // connecting spinner) until onConnected runs again after reconnect.
    public isWaitingForReconnect(): boolean { return !this.reconnectSuccess; }

    private async stopWithReboot(): Promise<boolean> {
        this.reconnectSuccess = false;
        this.stopEndedInReboot = true;
        await this.writeToDevice(this.BLE_STOP_MSG);
        return false;
    }
}
