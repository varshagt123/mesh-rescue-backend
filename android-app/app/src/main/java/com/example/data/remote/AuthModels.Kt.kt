package com.example.data.remote

data class LoginRequest(
    val username: String,
    val password: String
)

data class RegisterRequest(
    val name: String,
    val username: String,
    val email: String,
    val phone: String,
    val password: String
)

data class AuthUser(
    val id: Int,
    val name: String?,
    val username: String,
    val email: String?,
    val phone: String?,
    val role: String,
    val status: String?
)

data class AuthResponse(
    val message: String,
    val token: String,
    val user: AuthUser
)

data class ApiErrorResponse(
    val error: String?
)