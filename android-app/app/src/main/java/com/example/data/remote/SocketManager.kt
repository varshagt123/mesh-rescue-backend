
package com.example.data.remote

import io.socket.client.Ack
import io.socket.client.IO
import io.socket.client.Socket
import org.json.JSONObject

object SocketManager {

    private const val SOCKET_URL = "http://10.0.2.2:5000"

    private var socket: Socket? = null
    private var messageListener: ((JSONObject) -> Unit)? = null

    fun connect(token: String) {
        try {
            if (socket?.connected() == true) return

            socket?.disconnect()

            val options = IO.Options().apply {
                auth = mapOf("token" to token)
                reconnection = true
                reconnectionAttempts = Int.MAX_VALUE
                reconnectionDelay = 2000
            }

            socket = IO.socket(SOCKET_URL, options)
            attachMessageListener()
            socket?.connect()

        } catch (e: Exception) {
            e.printStackTrace()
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
            val data = args.firstOrNull() as? JSONObject ?: return@on
            messageListener?.invoke(data)
        }
    }

    fun isConnected(): Boolean = socket?.connected() == true

    fun sendMessage(
        content: String,
        recipient: String = "rescue_room",
        messageType: String = "CHAT",
        latitude: Double? = null,
        longitude: Double? = null,
        clientMsgId: String? = null,
        onAcknowledged: ((Boolean) -> Unit)? = null
    ) {
        val currentSocket = socket ?: return
        if (!currentSocket.connected()) return

        val data = JSONObject().apply {
            put("content", content)
            put("recipient", recipient)
            put("message_type", messageType)
            put("is_mesh", false)

            if (clientMsgId != null) put("client_msg_id", clientMsgId)
            if (latitude != null) put("latitude", latitude)
            if (longitude != null) put("longitude", longitude)
        }

        currentSocket.emit(
            "send_message",
            data,
            Ack { args ->
                val response = args.firstOrNull() as? JSONObject
                val success = response?.optBoolean("success", false) ?: false
                onAcknowledged?.invoke(success)
            }
        )
    }

    fun disconnect() {
        socket?.disconnect()
        socket = null
    }
}
