import {
  AudioQuality,
  IOSOutputFormat,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  type RecordingOptions,
} from "expo-audio";
import { File } from "expo-file-system";

// MERaLiON transcriptions accepts wav/mp3/ogg at 16 kHz mono only,
// so the mic fallback must record 16-bit PCM WAV, never the default m4a.
export const micRecordingOptions: RecordingOptions = {
  extension: ".wav",
  sampleRate: 16000,
  numberOfChannels: 1,
  bitRate: 256000,
  ios: {
    audioQuality: AudioQuality.MAX,
    outputFormat: IOSOutputFormat.LINEARPCM,
    linearPCMBitDepth: 16,
    linearPCMIsBigEndian: false,
    linearPCMIsFloat: false,
  },
  android: { outputFormat: "default", audioEncoder: "default" },
  web: { mimeType: "audio/wav" },
};

export async function ensureMicPermission(): Promise<boolean> {
  const status = await requestRecordingPermissionsAsync();
  return status.granted;
}

export async function enableRecordingMode(on: boolean) {
  await setAudioModeAsync({ allowsRecording: on, playsInSilentMode: !on });
}

export async function fileToBase64(uri: string): Promise<string> {
  return new File(uri).base64();
}
