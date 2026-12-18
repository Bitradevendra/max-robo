package com.petbot.companion.harness

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.OpenableColumns
import android.util.Log
import android.webkit.MimeTypeMap
import android.widget.Toast
import java.io.File
import java.io.FileOutputStream
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors

/**
 * PetBot Mobile "Send & Collect" Share Receiver
 *
 * Receives incoming Android Share Sheet intents (ACTION_SEND / ACTION_SEND_MULTIPLE)
 * when the user explicitly shares images, PDFs, audio clips, or text to "Lobo Pocket Vault".
 * Copies payloads safely into the app cache staging directory for ESP32-S3 MicroSD upload.
 */
class PetBotShareReceiverActivity : Activity() {

    companion object {
        private const val TAG = "PetBotShareReceiver"
        const val STAGING_DIR = "petbot-vault-staging"

        data class StagedVaultFile(
            val id: String,
            val fileName: String,
            val mimeType: String,
            val sizeBytes: Long,
            val filePath: String,
            val stagedTimestamp: Long
        )

        private val memoryRegistry = CopyOnWriteArrayList<StagedVaultFile>()
        private val ioExecutor = Executors.newSingleThreadExecutor()

        fun getStagingDir(context: Context): File {
            val dir = File(context.cacheDir, STAGING_DIR)
            if (!dir.exists()) {
                dir.mkdirs()
            }
            return dir
        }

        fun getPendingStagedFiles(context: Context): List<StagedVaultFile> {
            val dir = getStagingDir(context)
            val files = dir.listFiles() ?: return emptyList()
            val list = mutableListOf<StagedVaultFile>()

            for (f in files) {
                if (f.isFile) {
                    val extMime = MimeTypeMap.getSingleton()
                        .getMimeTypeFromExtension(f.extension.lowercase())
                    val mime = extMime ?: context.contentResolver.getType(Uri.fromFile(f)) ?: "application/octet-stream"
                    list.add(
                        StagedVaultFile(
                            id = f.name,
                            fileName = f.name,
                            mimeType = mime,
                            sizeBytes = f.length(),
                            filePath = f.absolutePath,
                            stagedTimestamp = f.lastModified()
                        )
                    )
                }
            }
            return list
        }

        fun clearPendingStagedFiles(context: Context): Boolean {
            val dir = getStagingDir(context)
            var allDeleted = true
            dir.listFiles()?.forEach { file ->
                if (!file.delete()) {
                    allDeleted = false
                }
            }
            memoryRegistry.clear()
            return allDeleted
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val currentIntent = intent
        ioExecutor.execute {
            var savedCount = 0
            var lastName = ""
            var hadError = false
            try {
                when (currentIntent?.action) {
                    Intent.ACTION_SEND -> {
                        val res = handleSingleSend(currentIntent)
                        savedCount = res.first
                        lastName = res.second
                    }
                    Intent.ACTION_SEND_MULTIPLE -> {
                        val res = handleMultipleSend(currentIntent)
                        savedCount = res.first
                        lastName = res.second
                    }
                    else -> {
                        Log.w(TAG, "Unhandled intent action: ${currentIntent?.action}")
                    }
                }
            } catch (e: Exception) {
                hadError = true
                Log.e(TAG, "Failed to process shared file: ${e.message}", e)
            }

            runOnUiThread {
                if (hadError || savedCount == 0) {
                    Toast.makeText(this, "Lobo Vault: Failed to import shared item", Toast.LENGTH_SHORT).show()
                } else if (savedCount == 1) {
                    Toast.makeText(this, "Saved $lastName to Lobo Pocket Vault", Toast.LENGTH_SHORT).show()
                } else {
                    Toast.makeText(this, "Saved $savedCount files to Lobo Pocket Vault", Toast.LENGTH_SHORT).show()
                }
                if (!isFinishing && !isDestroyed) {
                    finish()
                }
            }
        }
    }

    private fun extractSingleUri(intent: Intent): Uri? =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
        } else {
            @Suppress("DEPRECATION")
            intent.getParcelableExtra(Intent.EXTRA_STREAM)
        }

    private fun extractMultipleUris(intent: Intent): ArrayList<Uri>? =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java)
        } else {
            @Suppress("DEPRECATION")
            intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM)
        }

    private fun sanitizeFileName(raw: String): String {
        val base = File(raw).name.replace(Regex("[^a-zA-Z0-9._-]"), "_")
        return base.takeIf { it.isNotBlank() && it != "." && it != ".." }
            ?: "shared_${System.currentTimeMillis()}.bin"
    }

    private fun makeUniqueTargetFile(stagingDir: File, safeName: String): File {
        var candidate = File(stagingDir, safeName)
        if (!candidate.exists()) return candidate
        val dot = safeName.lastIndexOf('.')
        val stem = if (dot > 0) safeName.substring(0, dot) else safeName
        val ext = if (dot > 0) safeName.substring(dot) else ""
        var counter = 1
        while (candidate.exists()) {
            candidate = File(stagingDir, "${stem}_${System.currentTimeMillis()}_${counter++}$ext")
        }
        return candidate
    }

    private fun handleSingleSend(intent: Intent): Pair<Int, String> {
        val uri = extractSingleUri(intent)
            ?: intent.clipData?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.uri
        val text = intent.getStringExtra(Intent.EXTRA_TEXT)
            ?: intent.clipData?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.text?.toString()

        if (uri != null) {
            val savedName = saveUriToStaging(uri, intent.type ?: contentResolver.getType(uri))
            return if (savedName != null) 1 to savedName else 0 to ""
        } else if (!text.isNullOrBlank()) {
            val savedName = saveTextToStaging(text)
            return 1 to savedName
        }
        return 0 to ""
    }

    private fun handleMultipleSend(intent: Intent): Pair<Int, String> {
        val uris = LinkedHashSet<Uri>()
        extractMultipleUris(intent)?.let { uris.addAll(it) }
        val clip = intent.clipData
        if (clip != null) {
            for (i in 0 until clip.itemCount) {
                clip.getItemAt(i)?.uri?.let { uris.add(it) }
            }
        }
        var count = 0
        var lastName = ""
        for (uri in uris) {
            val savedName = saveUriToStaging(uri, contentResolver.getType(uri) ?: intent.type)
            if (savedName != null) {
                count++
                lastName = savedName
            }
        }
        return count to lastName
    }

    private fun saveUriToStaging(uri: Uri, mimeType: String?): String? {
        val rawName = queryFileName(uri) ?: "shared_${System.currentTimeMillis()}.${getExtFromMime(mimeType)}"
        val safeName = sanitizeFileName(rawName)
        val stagingDir = getStagingDir(this)
        val targetFile = makeUniqueTargetFile(stagingDir, safeName)

        val stream = contentResolver.openInputStream(uri)
        if (stream == null) {
            Log.w(TAG, "Unable to open InputStream for shared URI: $uri")
            return null
        }
        stream.use { input ->
            FileOutputStream(targetFile).use { output ->
                input.copyTo(output)
            }
        }

        if (memoryRegistry.size >= 64) {
            memoryRegistry.clear()
        }
        val item = StagedVaultFile(
            id = UUID.randomUUID().toString(),
            fileName = targetFile.name,
            mimeType = mimeType ?: "application/octet-stream",
            sizeBytes = targetFile.length(),
            filePath = targetFile.absolutePath,
            stagedTimestamp = System.currentTimeMillis()
        )
        memoryRegistry.add(item)

        Log.i(TAG, "Staged shared file for Lobo MicroSD: ${targetFile.name} (${targetFile.length()} bytes)")
        return targetFile.name
    }

    private fun saveTextToStaging(text: String): String {
        val stagingDir = getStagingDir(this)
        val fileName = "quick_note_${System.currentTimeMillis()}.txt"
        val targetFile = makeUniqueTargetFile(stagingDir, fileName)

        targetFile.writeText(text, Charsets.UTF_8)

        if (memoryRegistry.size >= 64) {
            memoryRegistry.clear()
        }
        val item = StagedVaultFile(
            id = UUID.randomUUID().toString(),
            fileName = targetFile.name,
            mimeType = "text/plain",
            sizeBytes = targetFile.length(),
            filePath = targetFile.absolutePath,
            stagedTimestamp = System.currentTimeMillis()
        )
        memoryRegistry.add(item)

        Log.i(TAG, "Staged shared text note for Lobo MicroSD: ${targetFile.name}")
        return targetFile.name
    }

    private fun queryFileName(uri: Uri): String? {
        var name: String? = null
        if (uri.scheme == "content") {
            val cursor = contentResolver.query(uri, null, null, null, null)
            cursor?.use {
                if (it.moveToFirst()) {
                    val nameIndex = it.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    if (nameIndex != -1) {
                        name = it.getString(nameIndex)
                    }
                }
            }
        }
        if (name == null) {
            name = uri.path?.let { File(it).name }
        }
        return name
    }

    private fun getExtFromMime(mime: String?): String {
        val resolved = mime?.let { MimeTypeMap.getSingleton().getExtensionFromMimeType(it) }
        if (!resolved.isNullOrBlank()) return resolved
        return when (mime) {
            "image/jpeg" -> "jpg"
            "image/png" -> "png"
            "image/webp" -> "webp"
            "audio/wav" -> "wav"
            "audio/mpeg" -> "mp3"
            "application/pdf" -> "pdf"
            "text/plain" -> "txt"
            else -> "bin"
        }
    }
}
