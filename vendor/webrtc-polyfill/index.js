// Muify does not use WebRTC peer connections for torrents. Keeping the
// polyfill's exports undefined makes simple-peer report WEBRTC_SUPPORT=false
// and lets WebTorrent use its TCP/uTP transports without loading the native
// libdatachannel addon (node-datachannel).
export const RTCPeerConnection = undefined;
export const RTCSessionDescription = undefined;
export const RTCIceCandidate = undefined;
export const RTCIceTransport = undefined;
export const RTCDataChannel = undefined;
export const RTCSctpTransport = undefined;
export const RTCDtlsTransport = undefined;
export const RTCCertificate = undefined;
export const MediaStream = undefined;
export const MediaStreamTrack = undefined;
export const MediaStreamTrackEvent = undefined;
export const RTCPeerConnectionIceEvent = undefined;
export const RTCDataChannelEvent = undefined;
export const RTCTrackEvent = undefined;
export const RTCError = undefined;
export const RTCErrorEvent = undefined;
export const RTCRtpTransceiver = undefined;
export const RTCRtpReceiver = undefined;
export const RTCRtpSender = undefined;

export default {
  RTCPeerConnection,
  RTCSessionDescription,
  RTCIceCandidate,
  RTCIceTransport,
  RTCDataChannel,
  RTCSctpTransport,
  RTCDtlsTransport,
  RTCCertificate,
  MediaStream,
  MediaStreamTrack,
  MediaStreamTrackEvent,
  RTCPeerConnectionIceEvent,
  RTCDataChannelEvent,
  RTCTrackEvent,
  RTCError,
  RTCErrorEvent,
  RTCRtpTransceiver,
  RTCRtpReceiver,
  RTCRtpSender
};
