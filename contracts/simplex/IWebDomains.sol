//SPDX-License-Identifier: MIT
pragma solidity ~0.8.26;

interface IWebDomains {
    enum State {
        Unregistered,
        Pending,
        Verified,
        Unverified,
        Expired
    }

    enum ChangeKind {
        None,
        Register,
        Takeover,
        SetLinks,
        SetSubdomain,
        RemoveSubdomain,
        SetPeriod,
        Transfer
    }

    struct Text {
        string key;
        string value;
    }

    struct Confirmation {
        uint64 checkedAt;
        bytes signature;
    }

    struct Change {
        ChangeKind kind;
        uint64 requestedAt;
        uint64 effectiveAt;
        address account;
        bytes32 token;
        uint64 period;
        uint32 linksVersion;
        string label;
    }

    struct DomainInfo {
        string domain;
        State state;
        address owner;
        bytes32 token;
        uint64 period;
        uint64 paidUntil;
        Change pending;
    }

    event ChangeRequested(
        bytes32 indexed node,
        ChangeKind kind,
        address indexed account,
        uint64 effectiveAt
    );
    event ChangeApplied(bytes32 indexed node, ChangeKind kind);
    event ChangeCancelled(bytes32 indexed node, ChangeKind kind);
    event ChangeDropped(bytes32 indexed node, ChangeKind kind);
    event Offered(bytes32 indexed node, address indexed to);
    event Renewed(bytes32 indexed node, uint64 paidUntil);
    event Refunded(
        bytes32 indexed node,
        address indexed payer,
        uint256 amount,
        uint256 credits
    );
    event RefundClaimed(address indexed payer, uint256 amount);
    event OracleConfirmed(uint8 indexed oracle, uint64 at);
    event OracleWithdrew(
        bytes32 indexed node,
        uint8 indexed oracle,
        bytes32 token
    );
    event Reconfirmed(bytes32 indexed node);
    event OraclesSet(address[2] signers);
    event PriceOracleSet(address priceOracle);
    event BeneficiarySet(address beneficiary);
    event RegistrarCreditsSet(address indexed registrar, uint256 credits);
    event FundsWithdrawn(address indexed to, uint256 amount);

    error InvalidDomain();
    error InvalidLabel();
    error InvalidPeriod(uint64 period);
    error InvalidYears(uint8 numYears);
    error TermTooLong(uint64 paidUntil);
    error InvalidConfirmation(uint8 oracle);
    error NotOwner();
    error NotOracle();
    error NotBeneficiary();
    error NotOffered();
    error WrongState(State state);
    error ChangePending(ChangeKind kind);
    error NothingToCancel();
    error NothingToRefund();
    error TooManySubdomains();
    error TooManyLinks();
    error UnknownSubdomain();
    error InsufficientPayment(uint256 required, uint256 paid);
    error InsufficientFunds(uint256 requested, uint256 available);
    error InsufficientCredits(uint256 required, uint256 available);
    error SignatureExpired();
    error InvalidNonce();
    error InvalidSignature();
    error RelayFailed();
    error TransferFailed();

    function register(
        string calldata domain,
        bytes32 random,
        uint64 period,
        Text[] calldata links,
        uint8 numYears,
        Confirmation[2] calldata confirmations
    ) external payable;

    function takeover(
        string calldata domain,
        bytes32 random,
        Text[] calldata links,
        uint8 numYears,
        Confirmation[2] calldata confirmations
    ) external payable;

    function setLinks(bytes32 node, Text[] calldata links) external;

    function setSubdomain(
        bytes32 node,
        string calldata label,
        Text[] calldata links
    ) external;

    function removeSubdomain(bytes32 node, string calldata label) external;

    function setPeriod(bytes32 node, uint64 period) external;

    function offer(bytes32 node, address to) external;

    function claim(bytes32 node) external;

    function cancel(bytes32 node) external;

    function renew(bytes32 node, uint8 numYears) external payable;

    function claimRefund() external;

    function settle(bytes32 node) external;

    function reconfirm(
        bytes32 node,
        Confirmation[2] calldata confirmations
    ) external;

    function relay(
        address signer,
        bytes calldata data,
        uint256 nonce,
        uint256 deadline,
        bytes calldata signature
    ) external payable;

    function confirmAll() external;

    function withdraw(bytes32 node, bytes32 token) external;

    function setOracles(address[2] calldata signers) external;

    function setPriceOracle(address priceOracle) external;

    function setBeneficiary(address beneficiary) external;

    function setRegistrarCredits(address registrar, uint32 credits) external;

    function withdrawFunds(uint256 amount) external;

    function text(
        bytes32 node,
        string calldata key
    ) external view returns (string memory);

    function info(bytes32 node) external view returns (DomainInfo memory);

    function domainCount() external view returns (uint256);

    function domainAt(
        uint256 index
    )
        external
        view
        returns (
            bytes32 node,
            string memory domain,
            bytes32 token,
            bytes32 pendingToken,
            uint64[2] memory withdrawnAt
        );

    function oracles() external view returns (address[2] memory);

    function confirmedAt() external view returns (uint64[2] memory);

    function subdomains(
        bytes32 node
    ) external view returns (string[] memory labels);

    function tokenOf(
        string calldata domain,
        address owner,
        bytes32 random
    ) external view returns (bytes32);

    function nodeOf(string calldata domain) external pure returns (bytes32);

    function price(uint8 numYears) external view returns (uint256);

    function confirmationDigest(
        string memory domain,
        bytes32 token,
        uint64 checkedAt
    ) external view returns (bytes32);
}
