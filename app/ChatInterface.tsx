"use client";

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Client,
  IdentifierKind,
  ReactionAction,
  ReactionSchema,
  decryptAttachment,
  type AsyncStreamProxy,
  type Attachment,
  type Conversation,
  type DecodedMessage,
  type Dm,
  type Identifier,
  type Reaction,
  type ReadReceipt,
  type RemoteAttachment,
  type Signer,
} from '@xmtp/browser-sdk';
import { AttachmentCodec, RemoteAttachmentCodec, type EncryptedEncodedContent } from '@xmtp/content-type-remote-attachment';
import { ReactionCodec } from '@xmtp/content-type-reaction';
import { ReadReceiptCodec } from '@xmtp/content-type-read-receipt';
import type { ContentCodec } from '@xmtp/content-type-primitives';
import { useAccount, useEnsName, useWalletClient, useSendTransaction } from 'wagmi';
import { isAddress, toBytes, parseEther } from 'viem';
import { TypingIndicatorCodec, type TypingIndicator } from './xmtpTypingIndicator';

const reactionCodec = new ReactionCodec() as unknown as ContentCodec;
const readReceiptCodec = new ReadReceiptCodec() as unknown as ContentCodec;
const typingIndicatorCodec = new TypingIndicatorCodec() as unknown as ContentCodec;
const attachmentCodec = new AttachmentCodec() as unknown as ContentCodec;
const remoteAttachmentCodec = new RemoteAttachmentCodec() as unknown as ContentCodec;
const typingIndicatorDuration = 4000;
const quickReactions = ['👍', '❤️', '😂'] as const;
const mockAttachmentUploads = new Map<string, Uint8Array>();

type ReactionContent =
  | Reaction
  | {
      reference: string;
      referenceInboxId?: string;
      action: 'added' | 'removed';
      content: string;
      schema: 'unicode' | 'shortcode' | 'custom';
    };

type AttachmentPreview = {
  error?: string;
  mimeType?: string;
  objectUrl?: string;
  status: 'loading' | 'loaded' | 'error';
};

const uploadToIPFS = async (encryptedData: EncryptedEncodedContent) => {
  const blob = new Blob([new Uint8Array(encryptedData.payload)]);
  const formData = new FormData();
  formData.append('file', blob);

  const response = await fetch('https://api.pinata.cloud/pinning/pinFileToIPFS', {
    method: 'POST',
    headers: {
      pinata_api_key: process.env.NEXT_PUBLIC_PINATA_API_KEY!,
      pinata_secret_api_key: process.env.NEXT_PUBLIC_PINATA_SECRET_API_KEY!,
    },
    body: formData,
  });

  if (!response.ok) {
    throw new Error('Failed to upload to Pinata');
  }

  const result = await response.json();
  return `https://gateway.pinata.cloud/ipfs/${result.IpfsHash}`;
};

const truncateAddress = (value: string) => {
  if (!isAddress(value)) return value;
  return `${value.slice(0, 6)}...${value.slice(-4)}`;
};

const truncateIdentifier = (value: string) => {
  if (isAddress(value)) return truncateAddress(value);
  if (value.length <= 18) return value;
  return `${value.slice(0, 10)}...${value.slice(-6)}`;
};

const isReactionContent = (content: unknown): content is ReactionContent =>
  typeof content === 'object' &&
  content !== null &&
  'reference' in content &&
  'action' in content &&
  'content' in content &&
  'schema' in content;

const isReactionMessage = (message: DecodedMessage): message is DecodedMessage<ReactionContent> =>
  message.contentType.typeId === 'reaction' && isReactionContent(message.content);

const isReadReceiptMessage = (message: DecodedMessage): message is DecodedMessage<ReadReceipt> =>
  message.contentType.typeId === 'readReceipt';

const isTypingIndicatorMessage = (message: DecodedMessage): message is DecodedMessage<TypingIndicator> =>
  message.contentType.typeId === 'typingIndicator';

const isRemoteAttachmentMessage = (message: DecodedMessage): message is DecodedMessage<RemoteAttachment> =>
  message.contentType.typeId === 'remoteStaticAttachment';

const isTextMessage = (message: DecodedMessage): message is DecodedMessage<string> => typeof message.content === 'string';

const chatContentMessages = (messages: DecodedMessage[]) =>
  messages.filter(
    (message) =>
      isTextMessage(message) ||
      isRemoteAttachmentMessage(message) ||
      isReactionMessage(message) ||
      isReadReceiptMessage(message) ||
      isTypingIndicatorMessage(message),
  );

const formatMessageTime = (sentAt: Date) =>
  new Intl.DateTimeFormat(undefined, {
    hour: 'numeric',
    minute: '2-digit',
  }).format(sentAt);

type ReactionBadge = {
  content: string;
  id: string;
  senderInboxId: string;
};

const getGroupedReactions = (messages: DecodedMessage[]) =>
  messages.reduce<Record<string, ReactionBadge[]>>((grouped, message) => {
    if (!isReactionMessage(message)) return grouped;

    const reaction = message.content;
    if (!reaction) return grouped;

    const isAdded = reaction.action === ReactionAction.Added || reaction.action === 'added';
    const isRemoved = reaction.action === ReactionAction.Removed || reaction.action === 'removed';
    const currentReactions = grouped[reaction.reference] ?? [];

    if (isRemoved) {
      grouped[reaction.reference] = currentReactions.filter(
        (badge) => !(badge.senderInboxId === message.senderInboxId && badge.content === reaction.content),
      );
      return grouped;
    }

    if (!isAdded) return grouped;

    const existingReactionIndex = currentReactions.findIndex(
      (badge) => badge.senderInboxId === message.senderInboxId && badge.content === reaction.content,
    );
    const nextReaction = {
      content: reaction.content,
      id: message.id,
      senderInboxId: message.senderInboxId,
    };

    grouped[reaction.reference] =
      existingReactionIndex >= 0
        ? currentReactions.map((badge, index) => (index === existingReactionIndex ? nextReaction : badge))
        : [...currentReactions, nextReaction];

    return grouped;
  }, {});

const getReadReceiptTimes = (messages: DecodedMessage[], ownInboxId: string) =>
  messages
    .filter((message) => isReadReceiptMessage(message) && message.senderInboxId !== ownInboxId)
    .map((message) => message.sentAt.getTime());

const hasReadReceiptAfter = (receiptTimes: number[], sentAt: Date) =>
  receiptTimes.some((receiptTime) => receiptTime >= sentAt.getTime());

const getEthereumAddress = (identifiers: Identifier[]) =>
  identifiers.find(
    (identifier) =>
      identifier.identifierKind === IdentifierKind.Ethereum &&
      isAddress(identifier.identifier),
  )?.identifier;

const getContactNameKey = (peerAddress: string) =>
  isAddress(peerAddress) ? peerAddress.toLowerCase() : peerAddress;

const loadContactNames = () => {
  if (typeof window === 'undefined') return {};

  try {
    return JSON.parse(window.localStorage.getItem('web3-chat-contact-names') ?? '{}') as Record<string, string>;
  } catch {
    return {};
  }
};

const saveContactNames = (names: Record<string, string>) => {
  window.localStorage.setItem('web3-chat-contact-names', JSON.stringify(names));
};

function EnsDisplayName({ customName, peerAddress }: { customName?: string; peerAddress: string }) {
  const address = isAddress(peerAddress) ? peerAddress : undefined;
  const { data: ensName } = useEnsName({
    address,
    chainId: 1,
    query: {
      enabled: Boolean(address),
    },
  });

  return customName ?? ensName ?? truncateIdentifier(peerAddress);
}

function SidebarItem({
  contactName,
  conversationId,
  isActive,
  onRename,
  onSelect,
  peerAddress,
}: {
  contactName?: string;
  conversationId: string;
  isActive: boolean;
  onRename: () => void;
  onSelect: () => void;
  peerAddress: string;
}) {
  return (
    <div
      className={`w-full cursor-pointer border-b border-white/5 px-4 py-3.5 text-left transition-all duration-200 ${
        isActive
          ? 'bg-gradient-to-r from-blue-600/20 to-indigo-600/10 border-l-2 border-l-blue-500'
          : 'hover:bg-white/5'
      }`}
    >
      <div className="flex items-center gap-3">
        <div className={`h-2 w-2 flex-none rounded-full ${ isActive ? 'bg-blue-400' : 'bg-slate-600' }`} />
        <button type="button" onClick={onSelect} className="min-w-0 flex-1 text-left">
          <div className="truncate text-sm font-semibold text-slate-100">
            <EnsDisplayName customName={contactName} peerAddress={peerAddress} />
          </div>
          <div className="mt-0.5 truncate text-xs text-slate-500">{truncateIdentifier(conversationId)}</div>
        </button>
        <button
          type="button"
          onClick={onRename}
          className="rounded-md border border-slate-700 px-2 py-1 text-[10px] text-slate-500 transition hover:border-blue-500 hover:text-blue-400"
        >
          Name
        </button>
      </div>
    </div>
  );
}

function ChatHeader({ contactName, peerAddress }: { contactName?: string; peerAddress?: string }) {
  return (
    <div className="border-b border-white/5 bg-slate-900/80 px-5 py-4 backdrop-blur-md">
      <div className="flex items-center gap-3">
        {peerAddress && (
          <div className="flex h-9 w-9 flex-none items-center justify-center rounded-full bg-gradient-to-br from-blue-500 to-indigo-600 text-sm font-bold text-white shadow-md">
            {(contactName ?? peerAddress).slice(0, 1).toUpperCase()}
          </div>
        )}
        <div className="min-w-0">
          <h3 className="truncate text-sm font-semibold text-slate-100">
            {peerAddress ? <EnsDisplayName customName={contactName} peerAddress={peerAddress} /> : 'Select a chat'}
          </h3>
          <p className="truncate text-xs text-slate-500">
            {peerAddress ? truncateIdentifier(peerAddress) : 'Choose a conversation or start a new one'}
          </p>
        </div>
        {peerAddress && <span className="ml-auto flex items-center gap-1.5 text-xs text-emerald-400"><span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />Online</span>}
      </div>
    </div>
  );
}

export default function ChatInterface() {
  const { isConnected } = useAccount();
  const { data: walletClient } = useWalletClient();
  const [xmtpClient, setXmtpClient] = useState<Client | null>(null);
  const [isLoading, setIsLoading] = useState(false);

  const [conversationsList, setConversationsList] = useState<Conversation[]>([]);
  const [conversationLabels, setConversationLabels] = useState<Record<string, string>>({});
  const [activeConversation, setActiveConversation] = useState<Conversation | null>(null);
  const [messages, setMessages] = useState<DecodedMessage[]>([]);
  const [messageText, setMessageText] = useState('');
  const [newRecipient, setNewRecipient] = useState('');
  const [contactNames, setContactNames] = useState<Record<string, string>>(loadContactNames);
  const [isPeerTyping, setIsPeerTyping] = useState(false);
  const [attachmentPreviews, setAttachmentPreviews] = useState<Record<string, AttachmentPreview>>({});
  const [isSendingAttachment, setIsSendingAttachment] = useState(false);
  const [isRecording, setIsRecording] = useState(false);
  const [isSendingPayment, setIsSendingPayment] = useState(false);
  const { sendTransactionAsync } = useSendTransaction();
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const typingIndicatorTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastTypingIndicatorSentAtRef = useRef(0);

  // Initialize the Decentralized Inbox
  const initXmtp = async () => {
    if (!walletClient) {
      console.error("Wallet is not fully connected yet.");
      return;
    }
    
    setIsLoading(true);
    try {
      const userAddress = walletClient.account.address.toLowerCase() as `0x${string}`;

      const xmtpSigner: Signer = {
        type: "EOA",
        getIdentifier: () => ({
          identifier: userAddress,
          identifierKind: IdentifierKind.Ethereum,
        }),
        signMessage: async (message: string) => {
          const signature = await walletClient.signMessage({
            account: walletClient.account,
            message,
          });

          return toBytes(signature);
        },
      };

      const client = (await Client.create(xmtpSigner, {
        codecs: [reactionCodec, readReceiptCodec, typingIndicatorCodec, attachmentCodec, remoteAttachmentCodec],
      })) as Client;
      setXmtpClient(client);

      await client.conversations.syncAll();

      const existingConversations = await client.conversations.list();
      setConversationsList(existingConversations);

      const labels = await Promise.all(
        existingConversations.map(async (conv) => [conv.id, await getConversationLabel(client, conv)] as const),
      );

      setConversationLabels((current) => ({
        ...Object.fromEntries(labels),
        ...current,
      }));
      
    } catch (error) {
      console.error("Could not initialize XMTP:", error);
      alert("Failed to initialize. Check the browser console (F12) for details.");
    } finally {
      setIsLoading(false);
    }
  };

  const resetXmtpState = useCallback(() => {
    xmtpClient?.close();
    setXmtpClient(null);
    setConversationsList([]);
    setConversationLabels({});
    setActiveConversation(null);
    setMessages([]);
    setMessageText('');
    setNewRecipient('');
    setIsPeerTyping(false);
    setAttachmentPreviews({});
    setIsSendingAttachment(false);
  }, [xmtpClient]);

  const renameContact = (peerAddress: string) => {
    const key = getContactNameKey(peerAddress);
    const currentName = contactNames[key] ?? '';
    const nextName = window.prompt('Display name for this chat', currentName)?.trim();

    if (nextName === undefined) return;

    setContactNames((current) => {
      const updated = { ...current };

      if (nextName) {
        updated[key] = nextName;
      } else {
        delete updated[key];
      }

      saveContactNames(updated);
      return updated;
    });
  };

  const getConversationLabel = async (client: Client, conv: Conversation) => {
    if ("peerInboxId" in conv) {
      const peerInboxId = await (conv as Dm).peerInboxId();

      try {
        const [inboxState] = await client.preferences.fetchInboxStates([peerInboxId]);
        return getEthereumAddress(inboxState?.accountIdentifiers ?? []) ?? peerInboxId;
      } catch (error) {
        console.warn("Could not resolve XMTP inbox to Ethereum address:", error);
        return peerInboxId;
      }
    }

    return String(conv.metadata?.conversationType ?? conv.id);
  };

  const refreshConversations = useCallback(async (client = xmtpClient) => {
    if (!client) return;

    const existingConversations = await client.conversations.list();
    setConversationsList(existingConversations);

    const labels = await Promise.all(
      existingConversations.map(async (conv) => [conv.id, await getConversationLabel(client, conv)] as const),
    );

    setConversationLabels((current) => ({
      ...Object.fromEntries(labels),
      ...current,
    }));
  }, [xmtpClient]);

  useEffect(() => {
    if (!xmtpClient) return;

    const loadConversations = async () => {
      await refreshConversations(xmtpClient);
    };

    loadConversations();
  }, [refreshConversations, xmtpClient]);

  useEffect(() => {
    if (isConnected) return;

    const resetDisconnectedClient = async () => {
      resetXmtpState();
    };

    resetDisconnectedClient();
  }, [isConnected, resetXmtpState]);

  const sendReadReceiptIfNeeded = useCallback(async (conv: Conversation, nextMessages: DecodedMessage[]) => {
    if (!xmtpClient) return;

    const hasUnreadIncomingText = nextMessages.some(
      (message) => (isTextMessage(message) || isRemoteAttachmentMessage(message)) && message.senderInboxId !== xmtpClient.inboxId,
    );

    if (!hasUnreadIncomingText) return;

    try {
      await conv.sendReadReceipt();
    } catch (error) {
      console.warn("Could not send read receipt:", error);
    }
  }, [xmtpClient]);

  const selectConversation = async (conv: Conversation) => {
    setActiveConversation(conv);
    setIsPeerTyping(false);
    await conv.sync();
    const initialMessages = await conv.messages();
    const nextMessages = chatContentMessages(initialMessages);
    setMessages(nextMessages);
    await sendReadReceiptIfNeeded(conv, nextMessages);
  };

  const handleStartNewConversation = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!xmtpClient || !newRecipient.trim()) return;

    try {
      const conv = await xmtpClient.conversations.createDmWithIdentifier({
        identifier: newRecipient.trim().toLowerCase(),
        identifierKind: IdentifierKind.Ethereum,
      });
      setConversationLabels((current) => ({
        ...current,
        [conv.id]: newRecipient.trim(),
      }));
      await refreshConversations();
      await selectConversation(conv);
      setNewRecipient('');
    } catch (error) {
      console.error("Error starting conversation", error);
    }
  };

  // Send a Message
  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeConversation || !messageText.trim()) return;
    
    await activeConversation.sendText(messageText);
    setMessageText('');
    const latestMessages = await activeConversation.messages();
    setMessages(chatContentMessages(latestMessages));
  };

  // In-chat ETH payment
  const handleSendPayment = async () => {
    if (!activeConversation) return;

    const activePeerAddress = activeConversation
      ? conversationLabels[activeConversation.id] ?? activeConversation.id
      : undefined;

    if (!activePeerAddress || !isAddress(activePeerAddress)) {
      alert('Cannot send payment: peer address is not a valid Ethereum address.');
      return;
    }

    const input = window.prompt('How much ETH do you want to send?', '0.001');
    if (input === null) return; // user cancelled

    const trimmed = input.trim();
    const amount = parseFloat(trimmed);
    if (isNaN(amount) || amount <= 0) {
      alert('Please enter a valid positive ETH amount.');
      return;
    }

    setIsSendingPayment(true);
    try {
      const txHash = await sendTransactionAsync({
        to: activePeerAddress as `0x${string}`,
        value: parseEther(trimmed),
      });

      const receipt = `💸 I just sent you ${trimmed} ETH!\nTransaction: ${txHash}`;
      await activeConversation.sendText(receipt);
      const latestMessages = await activeConversation.messages();
      setMessages(chatContentMessages(latestMessages));
    } catch (err) {
      console.error('Payment failed:', err);
      alert('Payment failed or was rejected. Check the console for details.');
    } finally {
      setIsSendingPayment(false);
    }
  };

  const sendTypingIndicator = useCallback(async () => {
    if (!activeConversation) return;

    const now = Date.now();
    if (now - lastTypingIndicatorSentAtRef.current < 2000) return;

    lastTypingIndicatorSentAtRef.current = now;

    try {
      await activeConversation.send(typingIndicatorCodec.encode({ status: 'typing' }), {
        shouldPush: false,
      });
    } catch (error) {
      console.warn("Could not send typing indicator:", error);
    }
  }, [activeConversation]);

  const handleMessageTextChange = (value: string) => {
    setMessageText(value);
    if (value.trim()) void sendTypingIndicator();
  };

  const handleImageSelected = async (file: File | undefined) => {
    if (!activeConversation || !file) return;

    if (!file.type.startsWith('image/')) {
      alert('Please select an image file.');
      return;
    }

    setIsSendingAttachment(true);

    try {
      const attachment = {
        filename: file.name,
        mimeType: file.type,
        data: new Uint8Array(await file.arrayBuffer()),
      };
      const encryptedAttachment = await RemoteAttachmentCodec.encodeEncrypted(attachment, new AttachmentCodec());
      const url = await uploadToIPFS(encryptedAttachment);

      await activeConversation.sendRemoteAttachment({
        url,
        contentDigest: encryptedAttachment.digest,
        salt: encryptedAttachment.salt,
        nonce: encryptedAttachment.nonce,
        secret: encryptedAttachment.secret,
        scheme: 'https',
        contentLength: encryptedAttachment.payload.length,
        filename: file.name,
      });

      const latestMessages = await activeConversation.messages();
      setMessages(chatContentMessages(latestMessages));
    } catch (error) {
      console.error("Could not send image attachment:", error);
      alert("Could not send image attachment. Check the browser console for details.");
    } finally {
      setIsSendingAttachment(false);
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    }
  };

  const handleToggleRecording = async () => {
    if (!activeConversation) return;

    if (isRecording) {
      // Stop recording — the ondataavailable / onstop chain will handle the upload
      mediaRecorderRef.current?.stop();
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mimeType = MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm' : 'audio/ogg';
      const recorder = new MediaRecorder(stream, { mimeType });
      audioChunksRef.current = [];

      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) audioChunksRef.current.push(e.data);
      };

      recorder.onstop = async () => {
        // Stop all mic tracks to release the indicator in the browser
        stream.getTracks().forEach((t) => t.stop());
        setIsRecording(false);
        setIsSendingAttachment(true);

        try {
          const audioBlob = new Blob(audioChunksRef.current, { type: mimeType });
          const filename = `voice-memo-${Date.now()}.${mimeType.split('/')[1]}`;
          const attachment = {
            filename,
            mimeType,
            data: new Uint8Array(await audioBlob.arrayBuffer()),
          };
          const encryptedAttachment = await RemoteAttachmentCodec.encodeEncrypted(attachment, new AttachmentCodec());
          const url = await uploadToIPFS(encryptedAttachment);

          await activeConversation.sendRemoteAttachment({
            url,
            contentDigest: encryptedAttachment.digest,
            salt: encryptedAttachment.salt,
            nonce: encryptedAttachment.nonce,
            secret: encryptedAttachment.secret,
            scheme: 'https',
            contentLength: encryptedAttachment.payload.length,
            filename,
          });

          const latestMessages = await activeConversation.messages();
          setMessages(chatContentMessages(latestMessages));
        } catch (err) {
          console.error('Could not send voice memo:', err);
          alert('Could not send voice memo. Check the browser console for details.');
        } finally {
          setIsSendingAttachment(false);
        }
      };

      mediaRecorderRef.current = recorder;
      recorder.start();
      setIsRecording(true);
    } catch (err) {
      console.error('Could not access microphone:', err);
      alert('Could not access microphone. Please grant microphone permissions.');
    }
  };

  const handleSendReaction = async (message: DecodedMessage, reactionContent: (typeof quickReactions)[number]) => {
    if (!activeConversation || !message.id) return;

    await activeConversation.sendReaction({
      reference: message.id,
      referenceInboxId: message.senderInboxId,
      action: ReactionAction.Added,
      content: reactionContent,
      schema: ReactionSchema.Unicode,
    });

    const latestMessages = await activeConversation.messages();
    setMessages(chatContentMessages(latestMessages));
  };

  // Listen for new messages in real-time
  useEffect(() => {
    let stream: AsyncStreamProxy<DecodedMessage> | undefined;
    
    const streamMessages = async () => {
      if (!activeConversation) return;
      
      stream = await activeConversation.stream();
      for await (const message of stream) {
        if (isTypingIndicatorMessage(message)) {
          if (message.senderInboxId === xmtpClient?.inboxId) continue;

          setIsPeerTyping(true);

          if (typingIndicatorTimeoutRef.current) {
            clearTimeout(typingIndicatorTimeoutRef.current);
          }

          typingIndicatorTimeoutRef.current = setTimeout(() => {
            setIsPeerTyping(false);
          }, typingIndicatorDuration);

          continue;
        }

        if (
          !isTextMessage(message) &&
          !isRemoteAttachmentMessage(message) &&
          !isReactionMessage(message) &&
          !isReadReceiptMessage(message)
        ) {
          continue;
        }

        setMessages((prev) => {
          const exists = prev.find((m) => m.id === message.id);
          if (exists) return prev;
          return [...prev, message];
        });

        if ((isTextMessage(message) || isRemoteAttachmentMessage(message)) && message.senderInboxId !== xmtpClient?.inboxId) {
          await sendReadReceiptIfNeeded(activeConversation, [message]);
        }
      }
    };

    streamMessages();

    return () => {
      if (stream) stream.return();
      if (typingIndicatorTimeoutRef.current) {
        clearTimeout(typingIndicatorTimeoutRef.current);
      }
    };
  }, [activeConversation, sendReadReceiptIfNeeded, xmtpClient]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  useEffect(() => {
    const remoteMessages = messages.filter(isRemoteAttachmentMessage);

    remoteMessages.forEach((message) => {
      if (!message.content || attachmentPreviews[message.id]) return;

      setAttachmentPreviews((current) => ({
        ...current,
        [message.id]: { status: 'loading' },
      }));

      const loadAttachment = async () => {
        try {
          const remoteAttachment = message.content;
          if (!remoteAttachment) return;

          let encryptedPayload = mockAttachmentUploads.get(remoteAttachment.url);
          
          if (!encryptedPayload) {
            if (remoteAttachment.url.includes('mock-ipfs.local')) {
              setAttachmentPreviews((current) => ({
                ...current,
                [message.id]: {
                  status: 'error',
                  error: 'Could not load image',
                },
              }));
              return;
            }
            const response = await fetch(remoteAttachment.url);
            if (!response.ok) {
              throw new Error(`Failed to fetch attachment: ${response.statusText}`);
            }
            encryptedPayload = new Uint8Array(await response.arrayBuffer());
          }
          const decryptedAttachment: Attachment = await decryptAttachment(encryptedPayload, remoteAttachment);
          const imageBuffer = new ArrayBuffer(decryptedAttachment.content.byteLength);
          new Uint8Array(imageBuffer).set(decryptedAttachment.content);
          const objectUrl = URL.createObjectURL(
            new Blob([imageBuffer], {
              type: decryptedAttachment.mimeType,
            }),
          );

          setAttachmentPreviews((current) => ({
            ...current,
            [message.id]: {
              status: 'loaded',
              mimeType: decryptedAttachment.mimeType,
              objectUrl,
            },
          }));
        } catch (error) {
          console.error("Could not load image attachment:", error);
          setAttachmentPreviews((current) => ({
            ...current,
            [message.id]: {
              status: 'error',
              error: 'Could not load image',
            },
          }));
        }
      };

      loadAttachment();
    });
  }, [attachmentPreviews, messages]);

  const visibleMessages = messages.filter((message) => isTextMessage(message) || isRemoteAttachmentMessage(message));
  const reactionsByMessageId = getGroupedReactions(messages);
  const readReceiptTimes = getReadReceiptTimes(messages, xmtpClient?.inboxId ?? '');

  // --- UI Renders ---

  if (!xmtpClient) {
    return (
      <div className="mt-8 flex flex-col items-center">
        <button
          onClick={initXmtp}
          disabled={isLoading}
          className="px-6 py-3 bg-blue-600 hover:bg-blue-700 text-white rounded-xl font-bold transition-all disabled:opacity-50"
        >
          {isLoading ? "Check your wallet..." : "Initialize Inbox"}
        </button>
      </div>
    );
  }

  return (
    <div className="mt-6 flex h-[700px] w-full max-w-6xl overflow-hidden rounded-2xl border border-white/10 bg-slate-950 text-white shadow-[0_0_60px_rgba(99,102,241,0.15)]">
      <aside className="flex w-[300px] flex-none flex-col border-r border-white/5 bg-slate-900/60 backdrop-blur-md">
        <div className="border-b border-white/5 p-4">
          <div className="flex items-center gap-2">
            <span className="text-lg">🌐</span>
            <h2 className="text-base font-bold tracking-tight text-white">Web3 Chat</h2>
          </div>
          <p className="mt-1 truncate text-[10px] text-slate-500">{xmtpClient.accountIdentifier?.identifier}</p>

          <form onSubmit={handleStartNewConversation} className="mt-3 flex gap-2">
            <input
              type="text"
              placeholder="0x address..."
              className="min-w-0 flex-1 rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-sm text-white placeholder-slate-600 outline-none transition focus:border-blue-500 focus:ring-1 focus:ring-blue-500/50"
              value={newRecipient}
              onChange={(e) => setNewRecipient(e.target.value)}
            />
            <button
              type="submit"
              className="rounded-lg bg-blue-600 px-3 py-2 text-sm font-semibold text-white transition hover:bg-blue-500 disabled:opacity-40"
              disabled={!newRecipient.trim()}
            >
              +
            </button>
          </form>
        </div>

        <div className="flex-1 overflow-y-auto">
          {conversationsList.length === 0 ? (
            <div className="px-4 py-8 text-center text-xs text-slate-600">No conversations yet.</div>
          ) : (
            conversationsList.map((conv) => {
              const isActive = activeConversation?.id === conv.id;
              const label = conversationLabels[conv.id] ?? conv.id;
              const contactName = contactNames[getContactNameKey(label)];

              return (
                <SidebarItem
                  key={conv.id}
                  contactName={contactName}
                  conversationId={conv.id}
                  isActive={isActive}
                  onRename={() => renameContact(label)}
                  onSelect={() => selectConversation(conv)}
                  peerAddress={label}
                />
              );
            })
          )}
        </div>
      </aside>

      <main className="flex min-w-0 flex-1 flex-col bg-gradient-to-b from-slate-950 to-slate-900">
        {(() => {
          const activePeerAddress = activeConversation
            ? conversationLabels[activeConversation.id] ?? activeConversation.id
            : undefined;

          return (
            <ChatHeader
              contactName={activePeerAddress ? contactNames[getContactNameKey(activePeerAddress)] : undefined}
              peerAddress={activePeerAddress}
            />
          );
        })()}

        {activeConversation ? (
          <>
            <div className="flex-1 space-y-4 overflow-y-auto p-5">
              {visibleMessages.length === 0 && (
                <div className="flex h-full items-center justify-center">
                  <div className="max-w-xs rounded-2xl border border-white/5 bg-white/5 px-8 py-10 text-center shadow-xl backdrop-blur-sm">
                    <p className="text-2xl">👋</p>
                    <p className="mt-3 text-sm font-semibold text-slate-200">Say hello!</p>
                    <p className="mt-1 text-xs text-slate-500">Your messages will appear here.</p>
                  </div>
                </div>
              )}

            {visibleMessages.map((msg, index) => {
              const isMe = msg.senderInboxId === xmtpClient.inboxId;
              const attachmentPreview = isRemoteAttachmentMessage(msg) ? attachmentPreviews[msg.id] : undefined;
              const messageReactions = reactionsByMessageId[msg.id] ?? [];
              const isRead = isMe && hasReadReceiptAfter(readReceiptTimes, msg.sentAt);
              return (
                <div key={msg.id ?? index} className={`flex ${isMe ? 'justify-end' : 'justify-start'}`}>
                  <div
                    className={`group relative flex max-w-[72%] flex-col ${messageReactions.length > 0 ? 'pb-4' : ''}`}
                  >
                    <div
                      className={`rounded-2xl px-4 py-3 ${
                        isMe
                          ? 'rounded-br-sm bg-gradient-to-r from-blue-600 to-indigo-600 text-white shadow-lg shadow-blue-900/40'
                          : 'rounded-bl-sm border border-white/5 bg-slate-800 text-slate-100 shadow-sm'
                      }`}
                    >
                      {isTextMessage(msg) ? (
                        <p className="break-words text-sm leading-5">{msg.content}</p>
                      ) : (
                        <div className="min-w-48 overflow-hidden rounded-lg bg-gray-950/40">
                          {attachmentPreview?.status === 'loaded' && attachmentPreview.objectUrl ? (
                            attachmentPreview.mimeType?.startsWith('audio/') ? (
                              <div className="flex flex-col gap-1 px-3 py-3">
                                <p className="mb-1 text-xs text-gray-400">🎤 Voice memo</p>
                                <audio controls src={attachmentPreview.objectUrl} className="max-w-full" />
                              </div>
                            ) : (
                              <img
                                src={attachmentPreview.objectUrl}
                                alt={msg.content?.filename ?? 'Shared image'}
                                className="max-h-72 w-full max-w-xs object-contain"
                              />
                            )
                          ) : (
                            <div className="flex min-h-32 min-w-48 items-center justify-center px-4 py-6 text-xs text-gray-300">
                              {attachmentPreview?.status === 'error' ? attachmentPreview.error : 'Loading media...'}
                            </div>
                          )}
                        </div>
                      )}
                      <p
                        className={`mt-1 flex items-center justify-end gap-1 text-[10px] leading-none ${
                          isMe ? 'text-blue-200/70' : 'text-slate-500'
                        }`}
                      >
                        <span>{formatMessageTime(msg.sentAt)}</span>
                        {isMe && (
                          <span className={isRead ? 'font-bold text-sky-300' : 'text-blue-200/50'}>
                            {isRead ? '✓✓' : '✓'}
                          </span>
                        )}
                      </p>
                    </div>

                    <div
                      className={`absolute top-1/2 hidden -translate-y-1/2 gap-1 rounded-full border border-white/10 bg-slate-900/95 p-1 shadow-xl backdrop-blur-sm group-hover:flex ${
                        isMe ? '-left-28' : '-right-28'
                      }`}
                    >
                      {quickReactions.map((reaction) => (
                        <button
                          key={reaction}
                          type="button"
                          onClick={() => handleSendReaction(msg, reaction)}
                          className="flex h-7 w-7 items-center justify-center rounded-full text-sm transition hover:scale-110 hover:bg-white/10"
                          aria-label={`React with ${reaction}`}
                        >
                          {reaction}
                        </button>
                      ))}
                    </div>

                    {messageReactions.length > 0 && (
                      <div
                        className={`absolute -bottom-0.5 flex gap-1 rounded-full border border-white/10 bg-slate-900 px-2 py-0.5 text-xs shadow-md ${
                          isMe ? 'right-2' : 'left-2'
                        }`}
                      >
                        {messageReactions.map((reaction) => (
                          <span key={reaction.id}>{reaction.content}</span>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
              <div ref={messagesEndRef} />
            </div>

            <div className="border-t border-white/5 bg-slate-950/80 px-5 pb-1 pt-2 backdrop-blur-sm">
              {isRecording && (
                <div className="flex items-center gap-2 text-xs text-red-400">
                  <span className="h-2 w-2 animate-pulse rounded-full bg-red-500" />
                  <span>Recording... tap 🎤 to stop</span>
                </div>
              )}
              {isSendingPayment && (
                <div className="flex items-center gap-2 text-xs text-emerald-400">
                  <span className="h-2 w-2 animate-pulse rounded-full bg-emerald-500" />
                  <span>Waiting for wallet approval...</span>
                </div>
              )}
              {isSendingAttachment && (
                <div className="flex items-center gap-2 text-xs text-blue-400">
                  <span>Uploading media</span>
                  <span className="flex gap-1" aria-hidden="true">
                    <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-blue-500" />
                    <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-blue-500 delay-75" />
                    <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-blue-500 delay-150" />
                  </span>
                </div>
              )}
              {isPeerTyping && !isSendingAttachment && !isSendingPayment && (
                <div className="flex items-center gap-2 text-xs text-slate-500">
                  <span>Typing</span>
                  <span className="flex gap-0.5" aria-hidden="true">
                    <span className="h-1 w-1 animate-bounce rounded-full bg-slate-500" style={{animationDelay:'0ms'}} />
                    <span className="h-1 w-1 animate-bounce rounded-full bg-slate-500" style={{animationDelay:'150ms'}} />
                    <span className="h-1 w-1 animate-bounce rounded-full bg-slate-500" style={{animationDelay:'300ms'}} />
                  </span>
                </div>
              )}
            </div>

            <form onSubmit={handleSend} className="flex items-center gap-2 border-t border-white/5 bg-slate-950/90 p-3 backdrop-blur-sm">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                className="hidden"
                onChange={(event) => {
                  void handleImageSelected(event.target.files?.[0]);
                }}
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="flex h-10 w-10 flex-none items-center justify-center rounded-xl border border-white/10 bg-white/5 text-base text-slate-300 transition-all hover:scale-105 hover:border-blue-500/50 hover:bg-blue-500/10 hover:text-blue-300 disabled:cursor-not-allowed disabled:opacity-40"
                disabled={isSendingAttachment || isRecording}
                aria-label="Attach image"
                title="Attach image"
              >
                {isSendingAttachment ? '⏳' : '📎'}
              </button>
              <button
                type="button"
                onClick={() => void handleToggleRecording()}
                className={`flex h-10 w-10 flex-none items-center justify-center rounded-xl border text-base transition-all hover:scale-105 disabled:cursor-not-allowed disabled:opacity-40 ${
                  isRecording
                    ? 'animate-pulse border-red-500/70 bg-red-500/10 text-red-400'
                    : 'border-white/10 bg-white/5 text-slate-300 hover:border-red-500/50 hover:bg-red-500/10 hover:text-red-400'
                }`}
                disabled={isSendingAttachment || isSendingPayment}
                aria-label={isRecording ? 'Stop recording' : 'Record voice memo'}
                title={isRecording ? 'Stop recording' : 'Record voice memo'}
              >
                🎤
              </button>
              <button
                type="button"
                onClick={() => void handleSendPayment()}
                className={`flex h-10 w-10 flex-none items-center justify-center rounded-xl border text-base transition-all hover:scale-105 disabled:cursor-not-allowed disabled:opacity-40 ${
                  isSendingPayment
                    ? 'animate-pulse border-emerald-500/70 bg-emerald-500/10 text-emerald-400'
                    : 'border-white/10 bg-white/5 text-slate-300 hover:border-emerald-500/50 hover:bg-emerald-500/10 hover:text-emerald-400'
                }`}
                disabled={isSendingAttachment || isRecording || isSendingPayment}
                aria-label="Send ETH payment"
                title="Send ETH payment"
              >
                💸
              </button>
              <input
                type="text"
                value={messageText}
                onChange={(e) => handleMessageTextChange(e.target.value)}
                onFocus={() => { void sendTypingIndicator(); }}
                placeholder="Type a message..."
                className="min-w-0 flex-1 rounded-xl border border-white/10 bg-white/5 px-4 py-2.5 text-sm text-white placeholder-slate-600 outline-none transition focus:border-blue-500/60 focus:ring-1 focus:ring-blue-500/30"
              />
              <button
                type="submit"
                className="rounded-xl bg-gradient-to-r from-blue-600 to-indigo-600 px-5 py-2.5 text-sm font-semibold text-white shadow-md shadow-blue-900/40 transition-all hover:scale-105 hover:brightness-110 disabled:opacity-40"
                disabled={!messageText.trim()}
              >
                Send
              </button>
            </form>
          </>
        ) : (
          <div className="flex flex-1 items-center justify-center">
            <div className="text-center">
              <p className="text-3xl">💬</p>
              <p className="mt-3 text-sm font-medium text-slate-400">Select a conversation</p>
              <p className="mt-1 text-xs text-slate-600">or start a new one from the sidebar</p>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
