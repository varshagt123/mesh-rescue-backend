
package com.example.data.mesh

import org.json.JSONObject
import java.util.UUID

data class BlePacketPayload(
    val id: String,
    val type: String,
    val senderId: String,
    val senderName: String,
    val recipientId: String,
    val priority: Int,
    val ttl: Int,
    val timestamp: Long,
    val body: String,
    val category: String = "",
    val location: String = "",
    val conversationId: String = ""
) {
    fun toJsonBytes(): ByteArray {
        val json = JSONObject().apply {
            put("id", id)
            put("type", type)
            put("sId", senderId)
            put("sName", senderName)
            put("rId", recipientId)
            put("pri", priority)
            put("ttl", ttl)
            put("ts", timestamp)
            put("body", body)

            if (category.isNotEmpty()) put("cat", category)
            if (location.isNotEmpty()) put("loc", location)
            if (conversationId.isNotEmpty()) {
                put("convId", conversationId)
            }
        }

        return json.toString().toByteArray(Charsets.UTF_8)
    }

    companion object {
        fun fromJsonBytes(bytes: ByteArray): BlePacketPayload? {
            return try {
                val json = JSONObject(String(bytes, Charsets.UTF_8))

                BlePacketPayload(
                    id = json.getString("id"),
                    type = json.optString("type", "MSG"),
                    senderId = json.optString("sId", "UNKNOWN"),
                    senderName = json.optString("sName", "Nearby User"),
                    recipientId = json.optString("rId", "BROADCAST"),
                    priority = json.optInt("pri", 20),
                    ttl = json.optInt("ttl", 3),
                    timestamp = json.optLong(
                        "ts",
                        System.currentTimeMillis()
                    ),
                    body = json.optString("body", ""),
                    category = json.optString("cat", ""),
                    location = json.optString("loc", ""),
                    conversationId = json.optString("convId", "")
                )
            } catch (e: Exception) {
                android.util.Log.e(
                    "BleProtocol",
                    "Failed to decode BLE packet",
                    e
                )
                null
            }
        }
    }
}
