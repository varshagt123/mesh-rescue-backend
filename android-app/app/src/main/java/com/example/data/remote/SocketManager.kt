
package com.example.data.remote

import android.util.Log
import io.socket.client.IO
import io.socket.client.Socket
import org.json.JSONObject
import java.util.UUID

object SocketManager {

    private const val SOCKET_URL = "http://172.21.3.151:5000"

    private var socket: Socket? = null
    private var messageListener: ((JSONObject) -> Unit)? = null
    private var connectionListener: (() -> Unit)? = null

    private val deviceId = "ANDROID-${UUID.randomUUID()}"

    fun connect(token: String) {
        try {
            socket?.disconnect()
            socket?.off()

            val options = IO.Options().apply {
                auth = mapOf("token" to token)
                reconnection = true
                reconnectionAttempts = Int.MAX_VALUE
                reconnectionDelay = 2000
            }

            socket = IO.socket(SOCKET_URL, options)

            socket?.on(Socket.EVENT_CONNECT) {
                Log.d("MeshSocket", "CONNECTED: ${socket?.id()}")

                connectionListener?.invoke()

                socket?.off("register_node_result")
                socket?.on("register_node_result") { args ->
                    Log.d(
                        "MeshSocket",
                        "Registration result: ${args.firstOrNull()}"
                    )
                }

                val payload = JSONObject().apply {
                    put("device_id", deviceId)
                }

                socket?.emit("register_node", payload)

                Log.d("MeshSocket", "Registering Android device: $deviceId")
            }

            socket?.on(Socket.EVENT_CONNECT_ERROR) { args ->
                Log.e(
                    "MeshSocket",
                    "CONNECTION ERROR: ${args.firstOrNull()}"
                )
            }

            socket?.on(Socket.EVENT_DISCONNECT) { args ->
                Log.e(
                    "MeshSocket",
                    "DISCONNECTED: ${args.firstOrNull()}"
                )
            }

            attachMessageListener()
            socket?.connect()

        } catch (e: Exception) {
            Log.e("MeshSocket", "Socket error", e)
        }
    }

    fun setOnMessageReceived(listener: ((JSONObject) -> Unit)?) {
        messageListener = listener
        attachMessageListener()
    }

    private fun attachMessageListener() {
        val currentSocket = socket ?: return

        currentSocket.off("receive_message")

        currentSocket.on("receive_message") { args ->
            val data = args.firstOrNull() as? JSONObject
                ?: return@on

            messageListener?.invoke(data)
        }
    }

    fun setOnConnected(listener: (() -> Unit)?) {
        connectionListener = listener

        if (isConnected()) {
            listener?.invoke()
        }
    }

    fun isConnected(): Boolean {
        return socket?.connected() == true
    }


    fun sendMessage(
        content: String,
        recipient: String = "rescue_room",
        messageType: String = "CHAT",
        latitude: Double? = null,
        longitude: Double? = null,
        clientMsgId: String? = null,
        onAcknowledged: ((Boolean) -> Unit)? = null
    ) {
        val currentSocket = socket
        Log.d("MeshSocket", "SEND SOCKET ID: ${currentSocket?.id()}")
        Log.d("MeshSocket", "SEND SOCKET CONNECTED: ${currentSocket?.connected()}")
        if (currentSocket == null || !currentSocket.connected()) {
            Log.e("MeshSocket", "Cannot send: socket disconnected")
            onAcknowledged?.invoke(false)
            return
        }

        val data = JSONObject().apply {
            put("content", content)
            put("recipient", recipient)
            put("message_type", messageType)
            put("is_mesh", false)

            if (clientMsgId != null) put("client_msg_id", clientMsgId)
            if (latitude != null) put("latitude", latitude)
            if (longitude != null) put("longitude", longitude)
        }

        Log.d("MeshSocket", "EMITTING EVENT: send_message")
        Log.d("MeshSocket", "MESSAGE DATA: $data")

        currentSocket.emit(
            "send_message",
            data,
            io.socket.client.Ack { args ->
                Log.d(
                    "MeshSocket",
                    "RAW SERVER ACK: ${args.contentToString()}"
                )

                val response = args.firstOrNull() as? JSONObject
                val success = response?.optBoolean("success", false) ?: false

                Log.d("MeshSocket", "Message acknowledgement: $response")
                onAcknowledged?.invoke(success)
            }
        )
    }


    fun syncOfflineMessages(
        messages: org.json.JSONArray,
        onResult: ((Boolean, Int, Int, Set<String>) -> Unit)? = null
    ) {
        val currentSocket = socket

        if (currentSocket == null || !currentSocket.connected()) {
            Log.e("MeshSocket", "Offline sync failed: socket disconnected")
            onResult?.invoke(false, 0, messages.length(), emptySet())
            return
        }

        Log.d("MeshSocket", "Starting offline sync: ${messages.length()} messages")

        currentSocket.emit(
            "sync_offline_messages",
            messages,
            io.socket.client.Ack { args ->
                val response = args.firstOrNull() as? JSONObject

                val success = response?.optBoolean("success", false) ?: false
                val synced = response?.optInt("synced", 0) ?: 0
                val skipped = response?.optInt("skipped", messages.length())
                    ?: messages.length()

                val acceptedIds = mutableSetOf<String>()
                val acceptedArray =
                    response?.optJSONArray("accepted_client_msg_ids")

                if (acceptedArray != null) {
                    for (i in 0 until acceptedArray.length()) {
                        val id = acceptedArray.optString(i).trim()
                        if (id.isNotEmpty()) {
                            acceptedIds.add(id)
                        }
                    }
                }

                Log.d(
                    "MeshSocket",
                    "Offline sync result: success=$success, synced=$synced, skipped=$skipped, acceptedIds=${acceptedIds.size}"
                )

                onResult?.invoke(success, synced, skipped, acceptedIds)
            }
        )
    }


    fun disconnect() {
        socket?.disconnect()
        socket?.off()
        socket = null
    }
}
